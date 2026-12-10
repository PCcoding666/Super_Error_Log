import { describe, expect, it } from 'vitest';
import { activatePlaybackAudioSession } from '../../client/src/explainer/audio.js';

describe('activatePlaybackAudioSession (issue #268)', () => {
  it('switches navigator.audioSession.type from ambient/auto to playback', () => {
    const ambient = { audioSession: { type: 'ambient' } };
    activatePlaybackAudioSession(ambient);
    expect(ambient.audioSession.type).toBe('playback');

    const auto = { audioSession: { type: 'auto' } };
    activatePlaybackAudioSession(auto);
    expect(auto.audioSession.type).toBe('playback');
  });

  it('does not rewrite type when already set to playback', () => {
    let writes = 0;
    const nav = {
      audioSession: {
        get type(): string { return 'playback'; },
        set type(_next: string) { writes += 1; },
      },
    };
    activatePlaybackAudioSession(nav);
    expect(writes).toBe(0);
  });

  it('ignores missing, null, or throwing audioSession implementations without throwing', () => {
    expect(() => activatePlaybackAudioSession(undefined)).not.toThrow();
    expect(() => activatePlaybackAudioSession(null)).not.toThrow();
    expect(() => activatePlaybackAudioSession({})).not.toThrow();
    expect(() => activatePlaybackAudioSession({ audioSession: null })).not.toThrow();

    const readOnlySession = {};
    Object.defineProperty(readOnlySession, 'type', {
      get: () => 'ambient',
      set: () => { throw new TypeError('read-only audioSession.type'); },
    });
    expect(() => activatePlaybackAudioSession({ audioSession: readOnlySession })).not.toThrow();

    const throwingGetter = {};
    Object.defineProperty(throwingGetter, 'audioSession', {
      get: () => { throw new Error('SecurityError'); },
    });
    expect(() => activatePlaybackAudioSession(throwingGetter)).not.toThrow();
  });
});
