// Tiny registry so the WS layer can feed xterm instances without React in between.
export interface TermHandle {
  write(data: string): void;
  reset(replay: string): void;
}
const handles = new Map<string, TermHandle>();
export const registerTerm = (id: string, h: TermHandle) => { handles.set(id, h); };
export const unregisterTerm = (id: string) => { handles.delete(id); };
export const termHandle = (id: string) => handles.get(id);
