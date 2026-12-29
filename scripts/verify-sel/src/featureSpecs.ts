export interface FeatureSpec {
  id: string;
  routes: readonly string[];
  testids: readonly string[];
}

/**
 * Executable typed feature map replacing the 53 KB markdown feature prose.
 * Verified against `client/src` and `src` on every `npm test` and `npm run verify:sel -- maintain`.
 */
export const FEATURE_SPECS: readonly FeatureSpec[] = [
  {
    id: 'add-to-home-screen',
    routes: ['/s/install'],
    testids: ['install-android', 'install-ios', 'settings-install'],
  },
  {
    id: 'capture',
    routes: ['/s/', '/s/new'],
    testids: [
      'capture-add', 'capture-count', 'capture-mode-bar', 'capture-mode-cancel',
      'capture-mode-hold', 'capture-mode-multi', 'capture-mode-sheet', 'capture-mode-single',
      'capture-overflow', 'capture-page-delete', 'capture-set-discard', 'capture-set-done',
      'capture-set-separate', 'capture-start', 'capture-tray',
    ],
  },
  {
    id: 'choose-stage',
    routes: ['/s/'],
    testids: ['empty-notebook', 'item-card', 'stage-choice', 'student-grade'],
  },
  {
    id: 'intake',
    routes: ['/s/new'],
    testids: [
      'candidate-delete', 'candidate-delete-selected', 'candidate-detail', 'candidate-detail-close',
      'candidate-detail-sheet', 'capture-set-done', 'day-filter-date', 'day-filter-empty',
      'day-filter-next', 'day-filter-prev', 'day-filter-toggle', 'detail-select',
      'intake-done', 'intake-hint', 'intake-question', 'intake-removal-undo', 'intake-removal-undo-button', 'pick-checkbox',
      'paper-directory', 'paper-contents', 'pick-page', 'pick-submit', 'question-delete', 'question-swipe-delete', 'upload-retry',
    ],
  },
  {
    id: 'item-detail',
    routes: ['/s/q/:id'],
    testids: [
      'answer-photo-add', 'answer-photo-input', 'back-link', 'chapter-picker', 'discard',
      'insight-retry', 'intake-question', 'item-answer', 'item-card', 'item-category',
      'item-cause', 'item-chapter', 'item-marking', 'item-more', 'item-photo',
      'item-photo-note', 'item-remark', 'item-skeleton', 'item-work', 'photo-back',
      'photo-viewer', 'question-text', 'remark-status', 'solution-close', 'solution-sheet',
      'stem-edit', 'text-edit', 'text-edit-input', 'text-edit-save', 'trace-edit',
      'trace-sheet', 'voice-button',
    ],
  },
  {
    id: 'login',
    routes: ['/s/', '/s/login'],
    testids: ['empty-notebook', 'invite-code-input', 'item-card', 'login-title', 'prefill-lead'],
  },
  {
    id: 'my-invite',
    routes: ['/s/account'],
    testids: [
      'invite-code-unavailable', 'invite-expiring', 'my-invite-code', 'my-invite-link',
      'my-invite-link-copy', 'my-invite-qr', 'recovery-pin', 'settings-my-invite',
    ],
  },
  {
    id: 'notebook',
    routes: ['/s/'],
    testids: [
      'back-link', 'capture-add', 'corner-search', 'discard-selected', 'empty-notebook',
      'home-skeleton', 'intake-done', 'intake-hint', 'intake-removal-undo', 'intake-removal-undo-button', 'item-card', 'notebook-filters',
      'settings-link', 'stage-filter', 'subject-switch', 'tag-filter',
    ],
  },
  {
    id: 'recover-invite',
    routes: ['/s/', '/s/recover'],
    testids: ['recover-link', 'registered-invite-code'],
  },
  {
    id: 'register',
    routes: ['/s/', '/s/recover', '/s/register'],
    testids: ['back-link', 'registered-invite-code', 'registration-code-input'],
  },
  {
    id: 'settings',
    routes: ['/s/me'],
    testids: [
      'account-role', 'back-link', 'logout', 'settings-install',
      'settings-link', 'settings-my-invite', 'student-grade',
    ],
  },
] as const;
