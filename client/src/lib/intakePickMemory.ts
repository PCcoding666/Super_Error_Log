/**
 * #288: the student's own intake decisions, kept only in this tab's app memory.
 *
 * Leaving intake and coming back (Ionic keeps pages alive / remounts them) must not resurrect a row
 * the student unchecked, nor drop a manual pick. A hard refresh, a new tab, or a copied
 * sessionStorage starts empty instead: nothing here is persisted, so history is never auto-selected
 * again from another session. Auto-preselect eligibility itself lives in the uploader's active-batch
 * record; this store only remembers what the student explicitly did.
 */
class IntakePickMemory {
  private namespace: string | undefined;
  readonly sources = new Map<string, { id: string; sourceKey?: string }[]>();
  belongsTo(namespace: string): boolean { return this.namespace === undefined || this.namespace === namespace; }
  bind(namespace: string): void {
    if (!this.belongsTo(namespace)) this.reset();
    this.namespace = namespace;
  }
  private touched = new Set<string>();
  private picks: Record<string, Set<string>> = {};
  /** Record an explicit toggle (single row, select-all, clear-all, detail sheet). */
  touch(key: string): void { this.touched.add(key); }
  isTouched(key: string): boolean { return this.touched.has(key); }
  touchedKeys(): ReadonlySet<string> { return this.touched; }
  picksSnapshot(): Record<string, Set<string>> { return this.picks; }
  replacePicks(picks: Record<string, Set<string>>): void { this.picks = picks; }
  /** A different student / namespace starts with no decisions. */
  reset(): void {
    this.namespace = undefined;
    this.touched = new Set();
    this.picks = {};
    this.sources.clear();
  }
}

export const intakePickMemory = new IntakePickMemory();
