import React from 'react';
import { Button, Switch } from 'pi-bot/client';
import { MATTERMOST_COPY } from './copy';
import {
  formatMattermostStatus,
  mattermostBotIdentity,
  mattermostServerUrlReady,
  mattermostSettingsToDraft,
  mattermostStatusTone,
  resolveMattermostSettings,
  type MattermostSettingsDraft,
} from './state';
import type { MattermostState } from './types';

export type MattermostLoadPhase = 'loading' | 'error' | 'denied' | 'ready';

export type MattermostUnpairStep = 'idle' | 'confirm' | 'pending';

export interface MattermostTabViewProps {
  phase: MattermostLoadPhase;
  loadError: string | null;
  state: MattermostState | null;
  token: string;
  pairing: boolean;
  reconnecting: boolean;
  unpairStep: MattermostUnpairStep;
  actionError: string | null;
  /** 设置表单草稿；为 null（首次加载渲染的一瞬）时退回后端值的草稿。 */
  settingsDraft: MattermostSettingsDraft | null;
  saving: boolean;
  saveError: string | null;
  saveSuccess: boolean;
  onRetry: () => void;
  onTokenChange: (value: string) => void;
  onPair: () => void;
  onReconnect: () => void;
  onBeginUnpair: () => void;
  onCancelUnpair: () => void;
  onConfirmUnpair: () => void;
  onSettingsChange: (patch: Partial<MattermostSettingsDraft>) => void;
  onSaveSettings: () => void;
}

/** 纯展示层：不取数、不轮询，状态全部由 props 喂进来（便于 SSR/单测直接断言每个状态）。 */
export const MattermostTabView: React.FC<MattermostTabViewProps> = ({
  phase,
  loadError,
  state,
  token,
  pairing,
  reconnecting,
  unpairStep,
  actionError,
  settingsDraft,
  saving,
  saveError,
  saveSuccess,
  onRetry,
  onTokenChange,
  onPair,
  onReconnect,
  onBeginUnpair,
  onCancelUnpair,
  onConfirmUnpair,
  onSettingsChange,
  onSaveSettings,
}) => {
  if (phase === 'loading') {
    return (
      <div className="pibot-mattermost">
        <p className="pibot-mattermost-muted" role="status">
          {MATTERMOST_COPY.loading}
        </p>
      </div>
    );
  }

  if (phase === 'denied') {
    return (
      <div className="pibot-mattermost">
        <p className="pibot-mattermost-error" role="alert">
          {MATTERMOST_COPY.scopeDenied}
        </p>
      </div>
    );
  }

  if (phase === 'error') {
    return (
      <div className="pibot-mattermost">
        <p className="pibot-mattermost-error" role="alert">
          {loadError || MATTERMOST_COPY.requestFailed}
        </p>
        <div className="pibot-mattermost-actions">
          <Button type="button" variant="outline" size="sm" onClick={onRetry}>
            {MATTERMOST_COPY.retry}
          </Button>
        </div>
      </div>
    );
  }

  if (!state) {
    return (
      <div className="pibot-mattermost">
        <p className="pibot-mattermost-muted" role="status">
          {MATTERMOST_COPY.loading}
        </p>
      </div>
    );
  }

  const savedSettings = resolveMattermostSettings(state);
  const draft = settingsDraft ?? mattermostSettingsToDraft(savedSettings);
  const serverUrlReady = mattermostServerUrlReady(state);
  const lastError =
    typeof state.lastError === 'string' && state.lastError.trim() !== '' ? state.lastError : null;
  const pairDisabled = pairing || saving || token.trim() === '' || !serverUrlReady;
  const pairedBusy = reconnecting || unpairStep === 'pending' || saving;

  return (
    <div className="pibot-mattermost">
      {state.paired ? (
        <>
          <section className="pibot-mattermost-card">
            <h3 className="pibot-mattermost-title">{MATTERMOST_COPY.pairedHeading}</h3>
            <dl className="pibot-mattermost-dl">
              <div className="pibot-mattermost-dl-row">
                <dt className="pibot-mattermost-dl-term">{MATTERMOST_COPY.botAccountLabel}</dt>
                <dd className="pibot-mattermost-dl-desc">{mattermostBotIdentity(state)}</dd>
              </div>
              <div className="pibot-mattermost-dl-row">
                <dt className="pibot-mattermost-dl-term">{MATTERMOST_COPY.statusLabel}</dt>
                <dd className="pibot-mattermost-dl-desc">
                  <span
                    className={`pibot-mattermost-badge pibot-mattermost-badge--${mattermostStatusTone(state.status)}`}
                    data-status={String(state.status)}
                  >
                    {formatMattermostStatus(state.status)}
                  </span>
                </dd>
              </div>
            </dl>

            {lastError && (
              <p className="pibot-mattermost-error" role="alert">
                {lastError}
              </p>
            )}
          </section>

          <div className="pibot-mattermost-actions">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={pairedBusy}
              onClick={onReconnect}
            >
              {reconnecting ? MATTERMOST_COPY.reconnectPending : MATTERMOST_COPY.reconnectAction}
            </Button>
            {unpairStep === 'idle' ? (
              <Button
                type="button"
                variant="danger"
                size="sm"
                disabled={pairedBusy}
                onClick={onBeginUnpair}
              >
                {MATTERMOST_COPY.unpairAction}
              </Button>
            ) : (
              <>
                <Button
                  type="button"
                  variant="danger"
                  size="sm"
                  disabled={pairedBusy}
                  onClick={onConfirmUnpair}
                >
                  {unpairStep === 'pending'
                    ? MATTERMOST_COPY.unpairPending
                    : MATTERMOST_COPY.unpairConfirmAction}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={unpairStep === 'pending'}
                  onClick={onCancelUnpair}
                >
                  {MATTERMOST_COPY.cancelAction}
                </Button>
              </>
            )}
          </div>
          {actionError && (
            <p className="pibot-mattermost-error" role="alert">
              {actionError}
            </p>
          )}
        </>
      ) : (
        <>
          <form
            className="pibot-mattermost-card"
            onSubmit={(event) => {
              event.preventDefault();
              onPair();
            }}
          >
            <h3 className="pibot-mattermost-title">{MATTERMOST_COPY.unpairedHeading}</h3>
            <p className="pibot-mattermost-muted">{MATTERMOST_COPY.unpairedGuide}</p>
            <label className="pibot-mattermost-field">
              <span className="pibot-mattermost-label">{MATTERMOST_COPY.tokenLabel}</span>
              <input
                className="pibot-mattermost-input"
                type="password"
                name="mattermost-token"
                autoComplete="off"
                data-1p-ignore
                data-lpignore="true"
                data-bwignore
                spellCheck={false}
                value={token}
                placeholder={MATTERMOST_COPY.tokenPlaceholder}
                disabled={pairing}
                onChange={(event) => onTokenChange(event.target.value)}
              />
            </label>
            <div className="pibot-mattermost-actions">
              <Button type="submit" variant="primary" size="sm" disabled={pairDisabled}>
                {pairing ? MATTERMOST_COPY.pairPending : MATTERMOST_COPY.pairAction}
              </Button>
            </div>
            {!serverUrlReady && (
              <p className="pibot-mattermost-hint">{MATTERMOST_COPY.serverUrlRequiredHint}</p>
            )}
          </form>
          {actionError && (
            <p className="pibot-mattermost-error" role="alert">
              {actionError}
            </p>
          )}
        </>
      )}

      <section className="pibot-mattermost-card">
        <h3 className="pibot-mattermost-title">{MATTERMOST_COPY.settingsHeading}</h3>

        <label className="pibot-mattermost-field">
          <span className="pibot-mattermost-label">{MATTERMOST_COPY.serverUrlFieldLabel}</span>
          <input
            className="pibot-mattermost-input"
            type="text"
            name="mattermost-server-url"
            autoComplete="off"
            spellCheck={false}
            placeholder={MATTERMOST_COPY.serverUrlFieldPlaceholder}
            value={draft.serverUrl}
            disabled={saving}
            onChange={(event) => onSettingsChange({ serverUrl: event.target.value })}
          />
        </label>

        <div className="pibot-mattermost-field pibot-mattermost-switch-row">
          <span className="pibot-mattermost-label">{MATTERMOST_COPY.replyInThreadLabel}</span>
          <Switch
            checked={draft.replyInThread}
            disabled={saving}
            aria-label={MATTERMOST_COPY.replyInThreadLabel}
            onCheckedChange={(checked) => onSettingsChange({ replyInThread: checked })}
          />
        </div>

        <label className="pibot-mattermost-field">
          <span className="pibot-mattermost-label">{MATTERMOST_COPY.allowChannelIdsLabel}</span>
          <input
            className="pibot-mattermost-input"
            type="text"
            name="mattermost-allow-channel-ids"
            autoComplete="off"
            spellCheck={false}
            placeholder={MATTERMOST_COPY.allowChannelIdsPlaceholder}
            value={draft.allowChannelIds}
            disabled={saving}
            onChange={(event) => onSettingsChange({ allowChannelIds: event.target.value })}
          />
        </label>

        <label className="pibot-mattermost-field">
          <span className="pibot-mattermost-label">{MATTERMOST_COPY.allowedUserIdsLabel}</span>
          <input
            className="pibot-mattermost-input"
            type="text"
            name="mattermost-allowed-user-ids"
            autoComplete="off"
            spellCheck={false}
            placeholder={MATTERMOST_COPY.allowedUserIdsPlaceholder}
            value={draft.allowedUserIds}
            disabled={saving}
            onChange={(event) => onSettingsChange({ allowedUserIds: event.target.value })}
          />
        </label>

        <div className="pibot-mattermost-field pibot-mattermost-switch-row">
          <span className="pibot-mattermost-label">{MATTERMOST_COPY.catchUpOnReconnectLabel}</span>
          <Switch
            checked={draft.catchUpOnReconnect}
            disabled={saving}
            aria-label={MATTERMOST_COPY.catchUpOnReconnectLabel}
            onCheckedChange={(checked) => onSettingsChange({ catchUpOnReconnect: checked })}
          />
        </div>

        <label className="pibot-mattermost-field">
          <span className="pibot-mattermost-label">{MATTERMOST_COPY.maxMessageCharsLabel}</span>
          <input
            className="pibot-mattermost-input"
            type="number"
            name="mattermost-max-message-chars"
            min={200}
            max={16000}
            step={1}
            placeholder={MATTERMOST_COPY.maxMessageCharsPlaceholder}
            value={draft.maxMessageChars}
            disabled={saving}
            onChange={(event) => onSettingsChange({ maxMessageChars: event.target.value })}
          />
        </label>

        <div className="pibot-mattermost-actions">
          <Button
            type="button"
            variant="primary"
            size="sm"
            disabled={saving}
            onClick={onSaveSettings}
          >
            {saving ? MATTERMOST_COPY.savePending : MATTERMOST_COPY.saveAction}
          </Button>
        </div>

        {saveError && (
          <>
            <p className="pibot-mattermost-error" role="alert">
              {saveError}
            </p>
            <div className="pibot-mattermost-actions">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={saving}
                onClick={onSaveSettings}
              >
                {MATTERMOST_COPY.retry}
              </Button>
            </div>
          </>
        )}

        <p
          className={saveSuccess ? 'pibot-mattermost-success' : 'pibot-mattermost-sr-only'}
          role="status"
        >
          {saveSuccess ? MATTERMOST_COPY.saveSuccess : ''}
        </p>
      </section>
    </div>
  );
};
