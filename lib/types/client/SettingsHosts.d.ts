/**
 * Settings section occupant (`settings.section`, id `remote-hosts`): the full
 * host manager, living in the DSH Settings dialog instead of the Remote tab.
 * Remote workspaces are managed only from the sidebar's Workspaces page, so
 * Settings keeps a single plugin page and no second copy of that list.
 *
 * The page also carries the profile-wide egress default and the plugin's two
 * view preferences at the bottom (auto-open the remote workspace, and its share
 * of the frame width) — see `auto-open-remote.ts` for the behaviour they drive.
 * Self-contained: the section fetches its own data so it works without any
 * injected face or sidebar.
 *
 * It also feeds the sidebar's shared store after a host mutation (see `reload`):
 * the Settings host list and the Remote tab list the same hosts, and a host
 * edited here should not need a full page reload to show up there.
 */
import { type ReactNode } from 'react';
import type { SettingsSectionOwnerProps } from '@deepseek-ai/dsh-client-ui-settings/client';
export declare function SettingsHostsSection(_props: SettingsSectionOwnerProps): ReactNode;
