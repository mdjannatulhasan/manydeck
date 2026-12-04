// Tiny registry so the WS layer can feed xterm instances without React in between.
export interface TermHandle {
  write(data: string): void;
  reset(replay: string, cols?: number, rows?: number): void;
  /** The session's terminal size changed (by a terminal on screen, here or in another tab). */
  size(cols: number, rows: number): void;
}
const handles = new Map<string, TermHandle>();
export const registerTerm = (id: string, h: TermHandle) => { handles.set(id, h); };
export const unregisterTerm = (id: string) => { handles.delete(id); };
export const termHandle = (id: string) => handles.get(id);
