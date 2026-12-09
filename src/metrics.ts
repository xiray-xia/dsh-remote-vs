/**
 * One bounded POSIX probe for the host monitor panel, and its pure parser.
 *
 * Why a shell one-liner instead of the helper or Python on the remote:
 * - the plugin targets bare POSIX hosts (the doctor probe already works this
 *   way); requiring `python3`/`psutil` would make the panel dead on a stock
 *   router or NAS;
 * - one `exec` over the pooled SSH channel needs no helper deploy and no
 *   version handshake, so the panel also works on a host the deploy pipeline
 *   never touched.
 *
 * Every fact is a marker line (`@@RVS-MET key detail`), so a banner printed by
 * a login shell or a stray line of a command can never be mistaken for a
 * measurement. A metric the host cannot answer is `null` (rendered as unknown),
 * never zero: a VM without a thermal zone has no temperature, it does not have
 * 0 °C.
 *
 * CPU% and the network rate are DELTAS over the previous sample: the caller
 * keeps the counters (`cpuPercent` / `netRateBps` below). The first sample is
 * honestly unknown instead of a made-up number.
 *
 * Linux is the supported source (`/proc`). A host that is not Linux simply
 * answers `unknown`, which the UI renders as "unknown", not as an empty host.
 */

/** Prefix of every control line the probe prints (also the "did it answer" proof). */
export const METRICS_MARK = '@@RVS-MET'

/**
 * Budget for the whole probe.
 *
 * A handful of `/proc` reads over one channel: if the host itself is stuck (a
 * hung mount, a thief of a process, a network blip) the route must answer with
 * the exec deadline instead of holding the monitor's poll forever.
 */
export const METRICS_TIMEOUT_MS = 8_000

/** CPU timers from `/proc/stat` (jiffies). */
export interface CpuCounters {
  /** user + nice + system + idle + iowait + irq + softirq + steal. */
  total: number
  /** idle + iowait. */
  idle: number
}

/** Cumulative network byte counters from `/proc/net/dev` (loopback excluded). */
export interface NetCounters {
  rx: number
  tx: number
}

/** What the probe process itself reported, for honest unknown/error wording. */
export interface MetricsParseOptions {
  exitCode: number | null
  timedOut?: boolean
  /** Connection error message when the command never ran. */
  error?: string | undefined
  stderr?: string
}

/**
 * The probe's answer.
 *
 * `state: 'unknown'` means the command ran but the data cannot be trusted (it
 * timed out, the channel died before an exit status, or the markers are
 * missing). A transport failure is classified by the caller (`HostMonitor`),
 * not here.
 */
export interface ParsedMetrics {
  state: 'ok' | 'unknown'
  reason?: string
  kernel: string | null
  cpuCores: number | null
  cpuModel: string | null
  ip: string | null
  /** `/etc/os-release` PRETTY_NAME, when the host has one. */
  distro: string | null
  /** `/proc/sys/kernel/hostname` (read as a file, not a forked command). */
  hostname: string | null
  uptimeSeconds: number | null
  load: [number, number, number] | null
  cpu: CpuCounters | null
  memTotalBytes: number | null
  memUsedBytes: number | null
  swapTotalBytes: number | null
  swapUsedBytes: number | null
  diskTotalBytes: number | null
  diskUsedBytes: number | null
  temperatureC: number | null
  net: NetCounters | null
  /** Processes in the current PID namespace (`/proc/<pid>` entries). */
  procCount: number | null
  /** Threads from `/proc/loadavg`'s `runnable/total` pair. */
  threadCount: number | null
  /** TCP sockets allocated, from `/proc/net/sockstat` (`inuse`). */
  tcpCount: number | null
  /** UDP sockets allocated, from `/proc/net/sockstat` (`inuse`). */
  udpCount: number | null
}

/**
 * The remote probe line.
 *
 * `printf` never interpolates the input; every value comes from a fixed local
 * command. `2>/dev/null` is only used where the missing tool/file is itself a
 * normal answer (`/proc` on a non-Linux host); the parser then sees an empty
 * value and reports it as unknown rather than as a zero.
 */
export function metricsCommand(): string {
  const mark = METRICS_MARK
  return [
    'export LC_ALL=C',
    `printf '%s begin\\n' '${mark}'`,
    `printf '%s kernel %s\\n' '${mark}' "$(uname -srm 2>/dev/null)"`,
    `printf '%s cores %s\\n' '${mark}' "$(getconf _NPROCESSORS_ONLN 2>/dev/null || nproc 2>/dev/null)"`,
    `printf '%s uptime %s\\n' '${mark}' "$(cut -d' ' -f1 /proc/uptime 2>/dev/null)"`,
    `printf '%s load %s\\n' '${mark}' "$(cut -d' ' -f1-3 /proc/loadavg 2>/dev/null)"`,
    `printf '%s cpu %s\\n' '${mark}' "$(awk '/^cpu /{print $2,$3,$4,$5,$6,$7,$8,$9; exit}' /proc/stat 2>/dev/null)"`,
    `printf '%s mem %s\\n' '${mark}' "$(awk '/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2} /^MemFree:/{f=$2} /^Buffers:/{b=$2} /^Cached:/{c=$2} END{if(t=="")exit; if(a=="")a=f+b+c; printf "%s %s", t, a}' /proc/meminfo 2>/dev/null)"`,
    // Swap is the other pair in the same file. A host WITHOUT swap answers `0 0`
    // (a real zero, shown as "no swap"); a host whose /proc/meminfo cannot be read
    // answers nothing (unknown). That distinction is the whole point of the line.
    `printf '%s swap %s\\n' '${mark}' "$(awk '/^SwapTotal:/{t=$2} /^SwapFree:/{f=$2} END{if(t=="")exit; printf "%s %s", t, f}' /proc/meminfo 2>/dev/null)"`,
    `printf '%s disk %s\\n' '${mark}' "$(df -Pk / 2>/dev/null | awk 'NR==2{print $2, $3}')"`,
    // `n` guards an empty-but-readable /proc/net/dev: no interface row means the
    // counters were not read, so the line prints nothing (unknown) instead of
    // `0 0` — the same rule the swap/socks lines follow.
    `printf '%s net %s\\n' '${mark}' "$(awk 'NR>2{iface=$1; sub(/:$/,"",iface); if(iface=="lo")next; rx+=$2; tx+=$10; n++} END{if(n==0)exit; printf "%s %s", rx+0, tx+0}' /proc/net/dev 2>/dev/null)"`,
    `printf '%s temp %s\\n' '${mark}' "$(for f in /sys/class/thermal/thermal_zone*/temp; do if [ -r "$f" ]; then cat "$f"; break; fi; done 2>/dev/null)"`,
    `printf '%s model %s\\n' '${mark}' "$(awk -F: '/model name/{sub(/^[ \\t]+/,"",$2); print $2; exit}' /proc/cpuinfo 2>/dev/null)"`,
    `printf '%s ip %s\\n' '${mark}' "$(hostname -I 2>/dev/null | awk '{print $1}')"`,
    // Process count without `ps`: the numeric entries of /proc are the processes
    // this PID namespace can see (a container answers with its own count). Pure
    // shell builtins — one loop, no fork.
    `printf '%s procs %s\\n' '${mark}' "$(n=0; for d in /proc/[0-9]*; do [ -d "$d" ] && n=$((n+1)); done; printf '%s' "$n")"`,
    // Thread count comes free with loadavg: `runnable/total`, and that total is the
    // kernel's thread count (kernel threads included). No `ps -eLf` needed.
    `printf '%s threads %s\\n' '${mark}' "$(awk '{split($4,a,"/"); print a[2]; exit}' /proc/loadavg 2>/dev/null)"`,
    // TCP/UDP socket counts without `ss`: the kernel's own allocation count, IPv4
    // and IPv6 summed. The two families live in DIFFERENT files, and a missing file
    // makes awk exit 2 without running END, so each path is guarded and only the
    // readable ones are passed to one awk (see the note above the probe).
    // `inuse` differs from `ss -t | wc -l` (which lists non-listening sockets only
    // by default) — the UI says "sockets", not "connections".
    `printf '%s socks %s\\n' '${mark}' "$(s=''; for f in /proc/net/sockstat /proc/net/sockstat6; do [ -r "$f" ] && s="$s $f"; done; [ -n "$s" ] && awk '/^TCP:/{t=$3} /^UDP:/{u=$3} /^TCP6:/{t6=$3} /^UDP6:/{u6=$3} END{if(t==""&&t6=="")exit; printf "%s %s", t+t6, u+u6}' $s)"`,
    // The distribution name, so a card can say "Debian 12" instead of only
    // "Linux 6.1.0". Quoted and unquoted PRETTY_NAME both come out bare. Two
    // candidate paths (os-release(5): /etc may be read-only or empty), each
    // guarded: an unreadable file would make awk exit 2 and print nothing.
    `printf '%s distro %s\\n' '${mark}' "$(for f in /etc/os-release /usr/lib/os-release; do [ -r "$f" ] || continue; v=$(awk -F= '/^PRETTY_NAME=/{sub(/^"/,"",$2); sub(/"$/,"",$2); print $2; exit}' "$f"); [ -n "$v" ] && { printf '%s' "$v"; break; }; done)"`,
    `printf '%s hostname %s\\n' '${mark}' "$(IFS= read -r h </proc/sys/kernel/hostname 2>/dev/null && printf '%s' "$h")"`,
    `printf '%s end\\n' '${mark}'`,
  ].join('\n')
}

/** Anchored marker: a metric line's content can never forge or split a marker. */
const LINE_RE = new RegExp(`^${METRICS_MARK} ([a-z]+)(?: (.*))?$`)

const EMPTY: Omit<ParsedMetrics, 'state' | 'reason'> = {
  kernel: null,
  cpuCores: null,
  cpuModel: null,
  ip: null,
  distro: null,
  hostname: null,
  uptimeSeconds: null,
  load: null,
  cpu: null,
  memTotalBytes: null,
  memUsedBytes: null,
  swapTotalBytes: null,
  swapUsedBytes: null,
  diskTotalBytes: null,
  diskUsedBytes: null,
  temperatureC: null,
  net: null,
  procCount: null,
  threadCount: null,
  tcpCount: null,
  udpCount: null,
}

function unavailable(reason: string): ParsedMetrics {
  return { state: 'unknown', reason, ...EMPTY }
}

function numberFrom(text: string | undefined): number | null {
  if (text === undefined || text.trim() === '') return null
  const value = Number(text.trim())
  return Number.isFinite(value) ? value : null
}

function intFrom(text: string | undefined): number | null {
  const value = numberFrom(text)
  return value === null ? null : Math.trunc(value)
}

function tokensOf(detail: string | undefined): string[] {
  return detail === undefined ? [] : detail.trim().split(/\s+/).filter(token => token !== '')
}

function textOf(facts: Map<string, string>, key: string): string | null {
  const value = facts.get(key)
  if (value === undefined) return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

/**
 * Parse the probe's stdout.
 *
 * Exit-code/timed-out/transport outcomes are answered BEFORE the markers so a
 * half-written probe can never be reported as a complete sample.
 */
export function parseMetrics(stdout: string, options: MetricsParseOptions): ParsedMetrics {
  if (options.error !== undefined && options.error !== '') return unavailable(options.error)
  if (options.timedOut === true) return unavailable(`probe timed out after ${METRICS_TIMEOUT_MS / 1000}s`)
  if (options.exitCode === null) return unavailable('the SSH channel closed before the probe exited')
  if (options.exitCode !== 0) {
    const stderr = (options.stderr ?? '').trim()
    const first = stderr.split(/\r?\n/)[0] ?? ''
    return unavailable(`probe exited with code ${options.exitCode}${first === '' ? '' : `: ${first}`}`)
  }

  const facts = new Map<string, string>()
  let sawBegin = false
  let sawEnd = false
  for (const raw of stdout.split(/\r?\n/)) {
    const match = LINE_RE.exec(raw.trim())
    if (match === null) continue
    const key = match[1]
    const detail = match[2] ?? ''
    // The marker regex carries its key group whenever it matches.
    if (key === undefined) continue
    if (key === 'begin') {
      sawBegin = true
      continue
    }
    if (key === 'end') {
      sawEnd = true
      continue
    }
    facts.set(key, detail)
  }
  if (!sawBegin) return unavailable('the probe did not start (no begin marker)')
  if (!sawEnd) return unavailable('the probe did not finish (no end marker)')

  const cpuTokens = tokensOf(facts.get('cpu'))
  const cpu = cpuTokens.length >= 8
    ? {
        total: cpuTokens.slice(0, 8).reduce((sum, token) => sum + (Number(token) || 0), 0),
        idle: (Number(cpuTokens[3]) || 0) + (Number(cpuTokens[4]) || 0),
      }
    : null

  const memTokens = tokensOf(facts.get('mem'))
  const memTotalKb = memTokens.length >= 2 ? numberFrom(memTokens[0]) : null
  const memAvailableKb = memTokens.length >= 2 ? numberFrom(memTokens[1]) : null
  const memTotalBytes = memTotalKb === null ? null : memTotalKb * 1024
  const memUsedBytes = memTotalBytes === null || memAvailableKb === null
    ? null
    : Math.max(0, memTotalBytes - memAvailableKb * 1024)

  const swapTokens = tokensOf(facts.get('swap'))
  const swapTotalKb = swapTokens.length >= 2 ? numberFrom(swapTokens[0]) : null
  const swapFreeKb = swapTokens.length >= 2 ? numberFrom(swapTokens[1]) : null
  const swapTotalBytes = swapTotalKb === null ? null : swapTotalKb * 1024
  const swapUsedBytes = swapTotalBytes === null || swapFreeKb === null
    ? null
    : Math.max(0, swapTotalBytes - swapFreeKb * 1024)

  const diskTokens = tokensOf(facts.get('disk'))
  const diskTotalKb = diskTokens.length >= 2 ? numberFrom(diskTokens[0]) : null
  const diskUsedKb = diskTokens.length >= 2 ? numberFrom(diskTokens[1]) : null
  const diskTotalBytes = diskTotalKb === null ? null : diskTotalKb * 1024
  const diskUsedBytes = diskUsedKb === null ? null : diskUsedKb * 1024

  const loadTokens = tokensOf(facts.get('load'))
  const load: [number, number, number] | null = loadTokens.length >= 3
    ? [Number(loadTokens[0]) || 0, Number(loadTokens[1]) || 0, Number(loadTokens[2]) || 0]
    : null

  const netTokens = tokensOf(facts.get('net'))
  const net: NetCounters | null = netTokens.length >= 2
    ? { rx: Number(netTokens[0]) || 0, tx: Number(netTokens[1]) || 0 }
    : null

  // The probe sums IPv4 (`sockstat`) and IPv6 (`sockstat6`) into one pair. A host
  // without either file answers nothing and stays unknown; a HALF-written line
  // (only one of the two protocols) is not half a measurement — both sides are
  // dropped, the same "unknown, never a guessed zero" rule as everywhere else.
  const sockTokens = tokensOf(facts.get('socks'))
  const tcpCount = sockTokens.length >= 2 ? intFrom(sockTokens[0]) : null
  const udpCount = sockTokens.length >= 2 ? intFrom(sockTokens[1]) : null

  const temperatureMilli = intFrom(facts.get('temp'))
  const temperatureC = temperatureMilli === null ? null : temperatureMilli / 1000

  // A Linux host always has CPU and memory under /proc. Disk alone (a macOS
  // `df`) is not enough: reporting that as an `ok` host would paint a green
  // "healthy" row while every live metric on it is unknown.
  if (cpu === null && memTotalBytes === null) {
    return unavailable('the probe answered without /proc CPU or memory (not a Linux host?)')
  }

  return {
    state: 'ok',
    kernel: textOf(facts, 'kernel'),
    cpuCores: intFrom(facts.get('cores')),
    cpuModel: textOf(facts, 'model'),
    ip: tokensOf(facts.get('ip'))[0] ?? null,
    distro: textOf(facts, 'distro'),
    hostname: textOf(facts, 'hostname'),
    uptimeSeconds: numberFrom(facts.get('uptime')),
    load,
    cpu,
    memTotalBytes,
    memUsedBytes,
    swapTotalBytes,
    swapUsedBytes,
    diskTotalBytes,
    diskUsedBytes,
    temperatureC,
    net,
    procCount: intFrom(facts.get('procs')),
    threadCount: intFrom(facts.get('threads')),
    tcpCount,
    udpCount,
  }
}

/**
 * CPU busy percentage between two counter samples.
 *
 * Null when a counter is missing, the sum did not advance, or the counters
 * went backwards (a reboot between the two samples): all three mean "unknown",
 * not "0%".
 */
export function cpuPercent(
  previous: CpuCounters | null | undefined,
  next: CpuCounters | null | undefined,
): number | null {
  if (previous === null || previous === undefined || next === null || next === undefined) return null
  const total = next.total - previous.total
  const idle = next.idle - previous.idle
  if (total <= 0 || idle < 0 || idle > total) return null
  return Math.min(100, Math.max(0, (1 - idle / total) * 100))
}

/**
 * Network bytes-per-second between two counter samples.
 *
 * Null when either counter is missing, the interval is not positive, or a
 * counter went backwards (a reboot): a rate computed from a reset counter is
 * noise, and showing it as a huge spike would be worse than "unknown".
 */
export function netRateBps(
  previous: NetCounters | null | undefined,
  next: NetCounters | null | undefined,
  elapsedMs: number | null | undefined,
): { rx: number; tx: number } | null {
  if (previous === null || previous === undefined || next === null || next === undefined) return null
  if (elapsedMs === null || elapsedMs === undefined || !Number.isFinite(elapsedMs) || elapsedMs <= 0) return null
  const rx = next.rx - previous.rx
  const tx = next.tx - previous.tx
  if (rx < 0 || tx < 0) return null
  const seconds = elapsedMs / 1000
  return { rx: rx / seconds, tx: tx / seconds }
}

/** Bytes as a percentage of a total; null when either side is unknown. */
export function usedPercent(used: number | null, total: number | null): number | null {
  if (used === null || total === null || total <= 0) return null
  return Math.min(100, Math.max(0, (used / total) * 100))
}
