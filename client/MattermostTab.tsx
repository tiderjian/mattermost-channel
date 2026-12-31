import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { MattermostApiClient } from './api';
import {
  classifyMattermostFailure,
  mattermostDraftToSettings,
  mattermostServerUrlReady,
  mattermostSettingsToDraft,
  mergeMattermostSettingsDraft,
  resolveMattermostSettings,
  type MattermostSettingsDraft,
} from './state';
import {
  MattermostTabView,
  type MattermostLoadPhase,
  type MattermostUnpairStep,
} from './MattermostTabView';
import type { MattermostSettings, MattermostState } from './types';

/** `active` 期间的轮询间隔（毫秒）。 */
export const MATTERMOST_POLL_MS = 3000;

export interface MattermostTabProps {
  botId: string | null;
  active: boolean;
  modalOpen: boolean;
  api: MattermostApiClient;
}

/**
 * Mattermost 选项卡容器：只在 `active && botId` 时取数；初次加载成功后的 active 期间
 * 每 3s 轮询一次 `GET /api/p/mattermost-channel/bots/:botId`；离开 tab / 卸载时清定时器。
 * 初次加载失败或 `scope_denied` 时不建轮询定时器；error 态等用户点「重试」重新加载。
 *
 * 设置表单：草稿由本容器持有，轮询/写入后的 state 只刷新**未被用户改动**的字段
 * （`mergeMattermostSettingsDraft`），切 Bot / 页签重开时重置为后端值。
 */
export const MattermostTab: React.FC<MattermostTabProps> = ({ botId, active, api }) => {
  const [phase, setPhase] = useState<MattermostLoadPhase>('loading');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [state, setState] = useState<MattermostState | null>(null);
  const [reloadSeq, setReloadSeq] = useState(0);

  const [token, setToken] = useState('');
  const [pairing, setPairing] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [unpairStep, setUnpairStep] = useState<MattermostUnpairStep>('idle');
  const [actionError, setActionError] = useState<string | null>(null);

  const [settingsDraft, setSettingsDraft] = useState<MattermostSettingsDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveSuccess, setSaveSuccess] = useState(false);

  const busyRef = useRef(false);
  const epochRef = useRef(0);
  const mountedRef = useRef(true);
  const botIdRef = useRef(botId);
  /** 上一次见到的后端 settings：用来判断草稿字段是否被用户改过（脏值）。 */
  const settingsBaselineRef = useRef<MattermostSettings | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 切到别的 Bot 时丢掉上一个 Bot 的表单状态（Token 输入、设置草稿、错误行、两步确认）。
  useEffect(() => {
    botIdRef.current = botId;
    setToken('');
    setPairing(false);
    setReconnecting(false);
    setUnpairStep('idle');
    setActionError(null);
    setSettingsDraft(null);
    setSaving(false);
    setSaveError(null);
    setSaveSuccess(false);
    settingsBaselineRef.current = null;
    setState(null);
    setLoadError(null);
    setPhase('loading');
    busyRef.current = false;
    epochRef.current += 1;
  }, [botId]);

  // state 刷新（轮询 / 配对 / 重连 / 解绑 / 保存响应）时合并草稿：没改过的字段跟新后端值，改过的保留。
  useEffect(() => {
    if (!state) {
      settingsBaselineRef.current = null;
      setSettingsDraft(null);
      return;
    }
    const nextSettings = resolveMattermostSettings(state);
    const previous = settingsBaselineRef.current;
    settingsBaselineRef.current = nextSettings;
    setSettingsDraft((draft) => {
      if (!draft || !previous) return mattermostSettingsToDraft(nextSettings);
      return mergeMattermostSettingsDraft(draft, previous, nextSettings);
    });
  }, [state]);

  useEffect(() => {
    if (!active || !botId) return undefined;
    let cancelled = false;
    let halted = false;
    let inFlight = false;
    let intervalId: ReturnType<typeof setInterval> | null = null;

    const stopPolling = () => {
      if (intervalId !== null) {
        clearInterval(intervalId);
        intervalId = null;
      }
    };

    // 重新加载（重试 / 页签重开）一律回到后端值，丢掉以前的草稿。
    settingsBaselineRef.current = null;
    setSettingsDraft(null);
    setSaving(false);
    setSaveError(null);
    setSaveSuccess(false);
    setPhase('loading');
    setLoadError(null);

    const refresh = async (initial: boolean): Promise<boolean> => {
      if (inFlight) return false;
      inFlight = true;
      const epochAtStart = epochRef.current;
      try {
        const next = await api.getState(botId);
        if (cancelled) return false;
        // 轮询期间若刚有写操作落地（epoch 变了），丢弃这份可能过期的快照。
        if (!initial && epochRef.current !== epochAtStart) return false;
        setState(next);
        setLoadError(null);
        setPhase('ready');
        return true;
      } catch (error) {
        if (cancelled) return false;
        const failure = classifyMattermostFailure(error);
        if (failure.kind === 'denied') {
          halted = true;
          stopPolling();
          setPhase('denied');
          return false;
        }
        // 初次加载失败显示错误行 + 重试；已就绪后的轮询抖动保留上一份状态。
        if (initial) {
          setLoadError(failure.message);
          setPhase('error');
        }
        return false;
      } finally {
        inFlight = false;
      }
    };

    const boot = async (): Promise<void> => {
      const loaded = await refresh(true);
      // 初次失败停在 error 态：不建轮询定时器，等用户点「重试」重新跑本 effect。
      if (!loaded || cancelled || halted) return;
      intervalId = setInterval(() => {
        void refresh(false);
      }, MATTERMOST_POLL_MS);
    };
    void boot();

    return () => {
      cancelled = true;
      stopPolling();
    };
  }, [active, botId, reloadSeq, api]);

  const handleRetry = useCallback(() => {
    setReloadSeq((value) => value + 1);
  }, []);

  const handlePair = useCallback(async () => {
    if (!botId || busyRef.current) return;
    const targetBotId = botId;
    const trimmed = token.trim();
    if (!trimmed) return;
    // 已保存的 serverUrl 为空时后端会 400；按钮同时被禁用，这里用同一判据兜底。
    if (!mattermostServerUrlReady(state)) return;
    busyRef.current = true;
    setPairing(true);
    setActionError(null);
    try {
      const next = await api.pair(targetBotId, trimmed);
      if (!mountedRef.current || botIdRef.current !== targetBotId) return;
      epochRef.current += 1;
      setState(next);
      setLoadError(null);
      setPhase('ready');
      setToken('');
      setUnpairStep('idle');
    } catch (error) {
      if (!mountedRef.current || botIdRef.current !== targetBotId) return;
      const failure = classifyMattermostFailure(error);
      if (failure.kind === 'denied') {
        setPhase('denied');
      } else {
        setActionError(failure.message);
      }
    } finally {
      // 已切到别的 Bot 时不要把新 Bot 的 busy 锁提前打开（新 Bot 自己的 effect 已重置过状态）。
      if (botIdRef.current === targetBotId) {
        busyRef.current = false;
        if (mountedRef.current) setPairing(false);
      }
    }
  }, [api, botId, state, token]);

  const handleReconnect = useCallback(async () => {
    if (!botId || busyRef.current) return;
    const targetBotId = botId;
    busyRef.current = true;
    setReconnecting(true);
    setActionError(null);
    try {
      const next = await api.reconnect(targetBotId);
      if (!mountedRef.current || botIdRef.current !== targetBotId) return;
      epochRef.current += 1;
      setState(next);
      setLoadError(null);
      setPhase('ready');
    } catch (error) {
      if (!mountedRef.current || botIdRef.current !== targetBotId) return;
      const failure = classifyMattermostFailure(error);
      if (failure.kind === 'denied') {
        setPhase('denied');
      } else {
        setActionError(failure.message);
      }
    } finally {
      if (botIdRef.current === targetBotId) {
        busyRef.current = false;
        if (mountedRef.current) setReconnecting(false);
      }
    }
  }, [api, botId]);

  const handleBeginUnpair = useCallback(() => {
    setActionError(null);
    setUnpairStep('confirm');
  }, []);

  const handleCancelUnpair = useCallback(() => {
    setActionError(null);
    setUnpairStep('idle');
  }, []);

  const handleConfirmUnpair = useCallback(async () => {
    if (!botId || busyRef.current) return;
    const targetBotId = botId;
    busyRef.current = true;
    setUnpairStep('pending');
    setActionError(null);
    try {
      const next = await api.unpair(targetBotId);
      if (!mountedRef.current || botIdRef.current !== targetBotId) return;
      epochRef.current += 1;
      setState(next);
      setLoadError(null);
      setPhase('ready');
      setUnpairStep('idle');
    } catch (error) {
      if (!mountedRef.current || botIdRef.current !== targetBotId) return;
      setUnpairStep('confirm');
      const failure = classifyMattermostFailure(error);
      if (failure.kind === 'denied') {
        setPhase('denied');
      } else {
        setActionError(failure.message);
      }
    } finally {
      if (botIdRef.current === targetBotId) busyRef.current = false;
    }
  }, [api, botId]);

  const handleSettingsChange = useCallback((patch: Partial<MattermostSettingsDraft>) => {
    setSettingsDraft((draft) => (draft ? { ...draft, ...patch } : draft));
    setSaveSuccess(false);
  }, []);

  const handleSaveSettings = useCallback(async () => {
    if (!botId || busyRef.current) return;
    const draft = settingsDraft;
    if (!draft) return;
    const targetBotId = botId;
    busyRef.current = true;
    setSaving(true);
    setSaveError(null);
    setSaveSuccess(false);
    try {
      const next = await api.saveSettings(targetBotId, mattermostDraftToSettings(draft));
      if (!mountedRef.current || botIdRef.current !== targetBotId) return;
      epochRef.current += 1;
      // 保存成功以服务端返回的 settings 为准（规范化后的值）。
      const nextSettings = resolveMattermostSettings(next);
      settingsBaselineRef.current = nextSettings;
      setSettingsDraft(mattermostSettingsToDraft(nextSettings));
      setState(next);
      setLoadError(null);
      setPhase('ready');
      setSaveSuccess(true);
    } catch (error) {
      if (!mountedRef.current || botIdRef.current !== targetBotId) return;
      const failure = classifyMattermostFailure(error);
      if (failure.kind === 'denied') {
        setPhase('denied');
      } else {
        // 保存失败只显示在设置表单里，不把整页打成加载 error 态。
        setSaveError(failure.message);
      }
    } finally {
      if (botIdRef.current === targetBotId) {
        busyRef.current = false;
        if (mountedRef.current) setSaving(false);
      }
    }
  }, [api, botId, settingsDraft]);

  if (!botId) return null;

  return (
    <MattermostTabView
      phase={phase}
      loadError={loadError}
      state={state}
      token={token}
      pairing={pairing}
      reconnecting={reconnecting}
      unpairStep={unpairStep}
      actionError={actionError}
      settingsDraft={settingsDraft}
      saving={saving}
      saveError={saveError}
      saveSuccess={saveSuccess}
      onRetry={handleRetry}
      onTokenChange={setToken}
      onPair={() => {
        void handlePair();
      }}
      onReconnect={() => {
        void handleReconnect();
      }}
      onBeginUnpair={handleBeginUnpair}
      onCancelUnpair={handleCancelUnpair}
      onConfirmUnpair={() => {
        void handleConfirmUnpair();
      }}
      onSettingsChange={handleSettingsChange}
      onSaveSettings={() => {
        void handleSaveSettings();
      }}
    />
  );
};
