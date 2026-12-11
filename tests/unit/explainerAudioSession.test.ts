import { describe, expect, it } from 'vitest';
import { activatePlaybackAudioSession } from '../../client/src/explainer/audio.js';

describe('activatePlaybackAudioSession (issue #268)', () => {
  it('switches navigator.audioSession.type to playback and restores previous type idempotently', () => {
    const ambient = { audioSession: { type: 'ambient' } };
    const restoreAmbient = activatePlaybackAudioSession(ambient);
    expect(ambient.audioSession.type).toBe('playback');
    restoreAmbient();
    expect(ambient.audioSession.type).toBe('ambient');
    // Calling restore a second time after user/voice changed session type must not clobber the new type
    ambient.audioSession.type = 'play-and-record';
    restoreAmbient();
    expect(ambient.audioSession.type).toBe('play-and-record');

    const auto = { audioSession: { type: 'auto' } };
    const restoreAuto = activatePlaybackAudioSession(auto);
    expect(auto.audioSession.type).toBe('playback');
    restoreAuto();
    expect(auto.audioSession.type).toBe('auto');
  });

  it('does not rewrite type or clobber on restore when already set to playback', () => {
    let writes = 0;
    const nav = {
      audioSession: {
        get type(): string { return 'playback'; },
        set type(_next: string) { writes += 1; },
      },
    };
    const restore = activatePlaybackAudioSession(nav);
    restore();
    expect(writes).toBe(0);
  });

  it('ignores explicit undefined, null, missing, or throwing audioSession implementations without throwing', () => {
    expect(() => activatePlaybackAudioSession(undefined)()).not.toThrow();
    expect(() => activatePlaybackAudioSession(null)()).not.toThrow();
    expect(() => activatePlaybackAudioSession({})()).not.toThrow();
    expect(() => activatePlaybackAudioSession({ audioSession: null })()).not.toThrow();

    const readOnlySession = {};
    Object.defineProperty(readOnlySession, 'type', {
      get: () => 'ambient',
      set: () => { throw new TypeError('read-only audioSession.type'); },
    });
    expect(() => activatePlaybackAudioSession({ audioSession: readOnlySession })()).not.toThrow();

    const throwingGetter = {};
    Object.defineProperty(throwingGetter, 'audioSession', {
      get: () => { throw new Error('SecurityError'); },
    });
    expect(() => activatePlaybackAudioSession(throwingGetter)()).not.toThrow();
  });
});
