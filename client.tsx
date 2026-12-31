import React from 'react';
import { defineClientPlugin } from 'pi-bot/client';
import './client/mattermost.css';
import { createMattermostApiClient } from './client/api';
import { MATTERMOST_COPY } from './client/copy';
import { MattermostTab } from './client/MattermostTab';

export {
  MattermostTab,
  MATTERMOST_POLL_MS,
  type MattermostTabProps,
} from './client/MattermostTab';
export { MattermostTabView, type MattermostTabViewProps } from './client/MattermostTabView';
export {
  createMattermostApiClient,
  type MattermostApiClient,
  type MattermostApiFn,
  type MattermostRequestOptions,
} from './client/api';
export {
  classifyMattermostFailure,
  formatMattermostStatus,
  isScopeDeniedError,
  mattermostBotIdentity,
  mattermostDraftToSettings,
  mattermostErrorText,
  mattermostServerUrlReady,
  mattermostSettingsToDraft,
  mattermostStatusTone,
  mergeMattermostSettingsDraft,
  resolveMattermostSettings,
  type MattermostFailure,
  type MattermostSettingsDraft,
  type MattermostStatusTone,
} from './client/state';
export { MATTERMOST_COPY, MATTERMOST_STATUS_LABELS } from './client/copy';
export type {
  MattermostBindingStatus,
  MattermostSettings,
  MattermostState,
  MattermostStateResponse,
} from './client/types';

function MattermostIcon({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 5h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H9l-4 3v-3H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Z" />
      <path d="M8 14V9l4 3 4-3v5" />
    </svg>
  );
}

interface MattermostBotSettingsTabEntryProps {
  bot: { id: string } | null;
  active: boolean;
  modalOpen: boolean;
}

export default defineClientPlugin({
  apply(ctx) {
    const apiClient = createMattermostApiClient(ctx.api);

    const MattermostTabEntry: React.FC<MattermostBotSettingsTabEntryProps> = ({
      bot,
      active,
      modalOpen,
    }) => (
      <MattermostTab
        botId={bot?.id ?? null}
        active={active}
        modalOpen={modalOpen}
        api={apiClient}
      />
    );

    const offTab = ctx.slots.registerKeyed('bot.settings.tab', 'mattermost', MattermostTabEntry, {
      meta: {
        id: 'mattermost',
        label: MATTERMOST_COPY.tabLabel,
        shortLabel: MATTERMOST_COPY.tabLabel,
        icon: MattermostIcon,
      },
    });

    ctx.effect(() => offTab);
  },
});
