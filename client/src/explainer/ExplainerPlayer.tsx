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
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { ItemExplainer } from '../../../src/web/apiTypes';
import { loadClips } from './audio';
import type { Engine } from './engine';
import { buildStage } from './scenes';
import { buildTimeline, playbackPlan, type Timeline } from './timeline';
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
  const anchorRef = useRef<{ base: number; at: number }>({ base: 0, at: 0 });
  const tRef = useRef(0);
  const playingRef = useRef(false);
  const rafRef = useRef(0);
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading');
  const [playing, setPlaying] = useState(false);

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
    const t = Math.min(tl.total, anchorRef.current.base + (ctx.currentTime - anchorRef.current.at));
    tRef.current = t;
    playingRef.current = false;
    setPlaying(false);
    stopSources();
    cancelAnimationFrame(rafRef.current);
    engineRef.current?.seek(t);
    paintTime(t);
  }, []);

  const play = useCallback((): void => {
    const ctx = ctxRef.current, tl = tlRef.current, engine = engineRef.current;
    if (!ctx || !tl || !engine || phase !== 'ready') return;
    void ctx.resume(); // iOS 必须在用户手势里恢复
    if (tRef.current >= tl.total - 0.01) tRef.current = 0;
    stopSources();
    const anchor = ctx.currentTime + 0.06;
    anchorRef.current = { base: tRef.current, at: anchor };
    for (const clip of playbackPlan(tl, tRef.current)) {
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
      const t = anchorRef.current.base + (ctx.currentTime - anchorRef.current.at);
      if (t >= tl.total) {
        tRef.current = tl.total;
        playingRef.current = false;
        setPlaying(false);
        stopSources();
        engine.seek(tl.total);
        paintTime(tl.total);
        return;
      }
      tRef.current = t;
      engine.seek(t);
      paintTime(t);
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  }, [phase]);

  const toggle = (): void => { if (playingRef.current) pause(); else play(); };
  const seek = (t: number): void => {
    const tl = tlRef.current;
    if (!tl) return;
    const wasPlaying = playingRef.current;
    if (wasPlaying) pause();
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
  const close = (): void => { pause(); props.onClose(); };

  // 打开时加载配音、建时间轴和动画；关闭时全部释放。
  useEffect(() => {
    let cancelled = false;
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) { setPhase('error'); return; }
    const ctx = new AC();
    ctxRef.current = ctx;
    void (async () => {
      const clips = await loadClips(ctx, audio);
      if (cancelled) return;
      for (const clip of clips) buffersRef.current.set(clip.lineId, clip.buffer);
      const tl = buildTimeline(script, script.lines.map(line => buffersRef.current.get(line.id)?.duration ?? 0));
      tlRef.current = tl;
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
      engineRef.current?.dispose();
      engineRef.current = null;
      void ctx.close();
      ctxRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [script, audio]);

  // 舞台按视口缩放（保持 9:16）。
  useEffect(() => {
    const viewport = viewportRef.current, scaler = scalerRef.current, stage = stageRef.current;
    if (!viewport || !scaler || !stage) return;
    const fit = (): void => {
      const scale = Math.min(viewport.clientWidth / 1080, viewport.clientHeight / 1920);
      scaler.style.width = `${1080 * scale}px`;
      scaler.style.height = `${1920 * scale}px`;
      stage.style.transform = `scale(${scale})`;
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, []);

  return <IonModal isOpen={true} onDidDismiss={props.onClose} className="explainer-modal" data-testid="explainer-player">
    <div className="xp-body">
      <div className="xp-viewport" ref={viewportRef} onClick={toggle} data-testid="explainer-stage-tap">
        <div className="xp-scaler" ref={scalerRef}>
          <div className="xp-stage" ref={stageRef} />
        </div>
        {phase === 'loading' ? <div className="xp-overlay"><IonSpinner name="crescent" /><span>正在加载讲解…</span></div> : null}
        {phase === 'error' ? <div className="xp-overlay"><span>讲解加载失败，稍后再试。</span></div> : null}
      </div>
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
