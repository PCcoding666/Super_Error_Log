/**
 * 讲解视频播放器（按需加载的一块）：没有视频文件——配音逐句播放，动画舞台由音频时钟驱动。
 * 打开时 fetch 全部配音 → decodeAudioData → 去首尾静音 → 用真实时长建时间轴 → 一次性排好所有动画（暂停）。
 * 播放：AudioContext 是主时钟，每句一个 BufferSource 按时间轴排在绝对时间上；rAF 里用
 * t = base + (ctx.currentTime - anchor) 驱动 engine.seek(t)，画面和声音永远同一时刻。
 * 暂停：停掉全部 source、记住 t；继续/拖动：从 t 重排（念到一半的句子 start(0, t - start) 接着播）。
 * iOS：AudioContext 在用户手势里 resume；第一次点按即恢复。
 */
import { IonButton, IonIcon, IonModal, IonSpinner } from '@ionic/react';
import { closeOutline, pauseOutline, playOutline, refreshOutline } from 'ionicons/icons';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ItemExplainer } from '../../../src/web/apiTypes';
import { activatePlaybackAudioSession, loadClips } from './audio';
import type { Engine } from './engine';
import { buildStage } from './scenes';
import { buildTimeline, playbackPlan, thinkingPoints, type ThinkingPoint, type Timeline } from './timeline';
import './stage.css';
import './player.css';

type ReadyState = Extract<ItemExplainer, { state: 'ready' }>;

const mmss = (s: number): string => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

export default function ExplainerPlayer(props: { state: ReadyState; onClose: () => void }): ReactNode {
  const { script, audio } = props.state;
  const viewportRef = useRef<HTMLDivElement>(null);
  const scalerRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const scrubRef = useRef<HTMLInputElement>(null);
  const timeRef = useRef<HTMLSpanElement>(null);
  const ctxRef = useRef<AudioContext | null>(null);
  const engineRef = useRef<Engine | null>(null);
  const tlRef = useRef<Timeline | null>(null);
  const buffersRef = useRef<Map<string, AudioBuffer>>(new Map());
  const sourcesRef = useRef<AudioBufferSourceNode[]>([]);
  const pointsRef = useRef<ThinkingPoint[]>([]);
  const anchorRef = useRef<{ base: number; at: number; stop?: ThinkingPoint }>({ base: 0, at: 0 });
  const tRef = useRef(0);
  const playingRef = useRef(false);
  const rafRef = useRef(0);
  const restoreSessionRef = useRef<(() => void) | null>(null);
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading');
  const [playing, setPlaying] = useState(false);
  const [interactive, setInteractive] = useState(false);
  const [waiting, setWaiting] = useState<ThinkingPoint | null>(null);
  const [showHint, setShowHint] = useState(false);

  const stopSources = (): void => {
    for (const source of sourcesRef.current) { try { source.stop(); } catch { /* 已停 */ } source.disconnect(); }
    sourcesRef.current = [];
  };
  const paintTime = (t: number): void => {
    if (scrubRef.current) scrubRef.current.value = String(t);
    if (timeRef.current) timeRef.current.textContent = `${mmss(t)} / ${mmss(tlRef.current?.total ?? 0)}`;
  };

  const pause = useCallback((): void => {
    const ctx = ctxRef.current, tl = tlRef.current;
    if (!ctx || !tl || !playingRef.current) return;
    const { base, at, stop } = anchorRef.current;
    const t = Math.min(stop?.end ?? tl.total, base + Math.max(0, ctx.currentTime - at));
    if (stop && t >= stop.end) setWaiting(stop);
    tRef.current = t;
    playingRef.current = false;
    setPlaying(false);
    stopSources();
    cancelAnimationFrame(rafRef.current);
    engineRef.current?.seek(t);
    paintTime(t);
  }, []);

  const restoreAudioSession = useCallback((): void => {
    restoreSessionRef.current?.();
    restoreSessionRef.current = null;
  }, []);

  const play = (guided = interactive): void => {
    const ctx = ctxRef.current, tl = tlRef.current, engine = engineRef.current;
    if (!ctx || !tl || !engine || phase !== 'ready') return;
    restoreSessionRef.current ??= activatePlaybackAudioSession();
    void ctx.resume(); // iOS 必须在用户手势里恢复
    if (tRef.current >= tl.total - 0.01) tRef.current = 0;
    setWaiting(null);
    setShowHint(false);
    stopSources();
    const anchor = ctx.currentTime + 0.06;
    // 只排到提问句为止。即使浏览器暂时不刷新画面，也不会提前播放下一句的答案。
    const stop = guided ? pointsRef.current.find(point => point.end > tRef.current) : undefined;
    anchorRef.current = { base: tRef.current, at: anchor, stop };
    for (const clip of playbackPlan(tl, tRef.current, stop?.end)) {
      const buffer = buffersRef.current.get(clip.lineId);
      if (!buffer) continue;
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      source.start(anchor + clip.when, clip.offset);
      sourcesRef.current.push(source);
    }
    playingRef.current = true;
    setPlaying(true);
    const tick = (): void => {
      if (!playingRef.current) return;
      const t = anchorRef.current.base + Math.max(0, ctx.currentTime - anchorRef.current.at);
      if (t >= (stop?.end ?? tl.total)) {
        pause();
        return;
      }
      tRef.current = t;
      engine.seek(t);
      paintTime(t);
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  };

  const changeMode = (guided: boolean): void => {
    if (interactive === guided) return;
    const resume = playingRef.current || !!waiting;
    if (playingRef.current) pause();
    setInteractive(guided);
    if (resume) play(guided);
  };

  const toggle = (): void => { if (playingRef.current) pause(); else play(); };
  const seek = (t: number): void => {
    const tl = tlRef.current;
    if (!tl) return;
    const wasPlaying = playingRef.current;
    if (wasPlaying) pause();
    setWaiting(null);
    tRef.current = Math.max(0, Math.min(tl.total, t));
    engineRef.current?.seek(tRef.current);
    paintTime(tRef.current);
    if (wasPlaying) play();
  };
  const replay = (): void => {
    if (playingRef.current) pause();
    tRef.current = 0;
    engineRef.current?.seek(0);
    paintTime(0);
    play();
  };
  const close = (): void => { pause(); restoreAudioSession(); props.onClose(); };

  // 打开时加载配音、建时间轴和动画；关闭时全部释放。
  // 详情页刷新数据时会传进来内容相同的新对象：按内容判断，内容没变就不重新加载（否则正在播的讲解会被打断、跳回开头）。
  const contentKey = useMemo(() => JSON.stringify([script, audio]), [script, audio]);
  useEffect(() => {
    let cancelled = false;
    tRef.current = 0;
    playingRef.current = false;
    setPlaying(false);
    setWaiting(null);
    setPhase('loading');
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) { setPhase('error'); return; }
    const ctx = new AC();
    ctxRef.current = ctx;
    // iOS 切后台、锁屏、来电会把音频挂起（interrupted/suspended）：时钟停住，界面却还以为在播。直接暂停，
    // 回来点播放（在手势里恢复音频）接着播（Qoder 独立审查提出）。只管当前这个 ctx，关掉旧的不影响新的。
    ctx.onstatechange = () => { if (ctxRef.current === ctx && ctx.state !== 'running') pause(); };
    void (async () => {
      const clips = await loadClips(ctx, audio);
      if (cancelled) return;
      for (const clip of clips) buffersRef.current.set(clip.lineId, clip.buffer);
      const tl = buildTimeline(script, script.lines.map(line => buffersRef.current.get(line.id)?.duration ?? 0));
      tlRef.current = tl;
      pointsRef.current = thinkingPoints(script, tl);
      engineRef.current = buildStage(stageRef.current!, script, tl);
      if (scrubRef.current) scrubRef.current.max = String(tl.total);
      paintTime(0);
      setPhase('ready');
    })().catch(() => { if (!cancelled) setPhase('error'); });
    return () => {
      cancelled = true;
      playingRef.current = false;
      cancelAnimationFrame(rafRef.current);
      stopSources();
      restoreAudioSession();
      engineRef.current?.dispose();
      engineRef.current = null;
      void ctx.close();
      ctxRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contentKey]);

  // 页面切到后台（切 App、锁屏）就暂停：iOS 会挂起音频，回来再点播放接着播。
  useEffect(() => {
    const onVisibility = (): void => { if (document.visibilityState === 'hidden') pause(); };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [pause]);

  // 舞台按视口缩放（保持 9:16）。IonModal 的内容在挂载后才进 DOM，所以用回调 ref：视口元素出现时再开始量，
  // 并一直跟着视口尺寸变（弹层动画、横竖屏切换）。视口还没有尺寸时不缩放。
  const observerRef = useRef<ResizeObserver | null>(null);
  const viewportCallback = useCallback((viewport: HTMLDivElement | null): void => {
    viewportRef.current = viewport;
    observerRef.current?.disconnect();
    observerRef.current = null;
    if (!viewport) return;
    const fit = (): void => {
      const scaler = scalerRef.current, stage = stageRef.current;
      if (!scaler || !stage || !viewport.clientWidth || !viewport.clientHeight) return;
      const scale = Math.min(viewport.clientWidth / 1080, viewport.clientHeight / 1920);
      scaler.style.width = `${1080 * scale}px`;
      scaler.style.height = `${1920 * scale}px`;
      stage.style.transform = `scale(${scale})`;
    };
    fit();
    observerRef.current = new ResizeObserver(fit);
    observerRef.current.observe(viewport);
  }, []);
  useEffect(() => () => observerRef.current?.disconnect(), []);

  return <IonModal isOpen={true} onDidDismiss={props.onClose} className="explainer-modal" data-testid="explainer-player">
    <div className="xp-body">
      <div className="xp-modes" role="group" aria-label="讲题模式">
        <button type="button" aria-pressed={!interactive} onClick={() => changeMode(false)}>连续讲解</button>
        <button type="button" aria-pressed={interactive} onClick={() => changeMode(true)}>交互模式</button>
      </div>
      <div className="xp-viewport" ref={viewportCallback} onClick={toggle} data-testid="explainer-stage-tap">
        <div className="xp-scaler" ref={scalerRef}>
          <div className="xp-stage" ref={stageRef} />
        </div>
        {/* 没在播时舞台中间给一个大的播放提示（iOS 必须点一下才能出声；开头卡片还是空的，不提示学生会以为卡住了）。点舞台任意处都能播放。 */}
        {phase === 'ready' && !playing && !waiting ? <div className="xp-start" aria-hidden="true" data-testid="explainer-start-cue"><IonIcon icon={playOutline} /></div> : null}
        {phase === 'loading' ? <div className="xp-overlay"><IonSpinner name="crescent" /><span>正在加载讲解…</span></div> : null}
        {phase === 'error' ? <div className="xp-overlay"><span>讲解加载失败，稍后再试。</span></div> : null}
      </div>
      {interactive && phase === 'ready' ? <div className="xp-think" aria-live="polite">
        {waiting ? <>
          <p>{showHint ? waiting.hint : '试着写出下一步，再听听为什么。'}</p>
          <button type="button" onClick={() => { seek(waiting.start); play(); }}>重听问题</button>
          <button type="button" aria-expanded={showHint} onClick={() => setShowHint(value => !value)}>{showHint ? '收起提示' : '看提示'}</button>
          <button type="button" onClick={() => play()}>继续讲解</button>
        </> : '讲到关键问题会停下，你可以看提示或继续听。'}
      </div> : null}
      <div className="xp-controls">
        <IonButton fill="clear" onClick={toggle} disabled={phase !== 'ready'} data-testid="explainer-toggle" aria-label={playing ? '暂停' : '播放'}>
          <IonIcon slot="icon-only" icon={playing ? pauseOutline : playOutline} />
        </IonButton>
        <span className="xp-time" ref={timeRef} data-testid="explainer-time">00:00 / 00:00</span>
        <input className="xp-scrub" ref={scrubRef} type="range" min={0} max={100} step={0.01} defaultValue={0} disabled={phase !== 'ready'}
          onInput={event => seek(Number((event.target as HTMLInputElement).value))} data-testid="explainer-scrubber" aria-label="进度" />
        <IonButton fill="clear" onClick={replay} disabled={phase !== 'ready'} data-testid="explainer-replay" aria-label="重播">
          <IonIcon slot="icon-only" icon={refreshOutline} />
        </IonButton>
        <IonButton fill="clear" onClick={close} data-testid="explainer-close" aria-label="关闭">
          <IonIcon slot="icon-only" icon={closeOutline} />
        </IonButton>
      </div>
    </div>
  </IonModal>;
}
