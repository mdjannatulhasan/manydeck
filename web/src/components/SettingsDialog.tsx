import { useEffect, useState } from 'react';
import type { Profile, Template, ToolKind } from '@shared/types';
import { api } from '../api';
import { closeDialog, patchApp, toast, useStore } from '../store';
import { askNotificationPermission, beep, notificationPermission } from '../notify';
import { toolLabel } from '../util';
import { ConfirmModal, Icon, Modal } from './common';

type Tab = 'profiles' | 'templates' | 'notifications' | 'shell';
const SWATCHES = ['#7c8cff', '#f2994a', '#2dd4bf', '#c084fc', '#60a5fa', '#f472b6', '#a3e635', '#fbbf24', '#fb7185', '#94a3b8'];
const TOOLS: ToolKind[] = ['claude', 'codex', 'gemini', 'aider', 'opencode', 'cursor-agent', 'custom'];

async function refresh() {
  try { const s = await api.state(); patchApp({ profiles: s.profiles, templates: s.templates, settings: s.settings }); } catch { /* ws will catch up */ }
}
const guard = async (fn: () => Promise<unknown>, ok?: string) => {
  try { await fn(); if (ok) toast(ok, 'success'); await refresh(); } catch (e) { toast((e as Error).message, 'error'); }
};

export function SettingsDialog() {
  const [tab, setTab] = useState<Tab>('profiles');
  const tabs: [Tab, string][] = [['profiles', 'Profiles'], ['templates', 'Templates'], ['notifications', 'Notifications'], ['shell', 'Shell & hooks']];
  return (
    <Modal title="Settings" wide onClose={closeDialog}>
      <div className="seg" role="tablist" aria-label="Settings sections">
        {tabs.map(([id, l]) => <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? 'on' : ''} onClick={() => setTab(id)}>{l}</button>)}
      </div>
      {tab === 'profiles' && <ProfilesTab />}
      {tab === 'templates' && <TemplatesTab />}
      {tab === 'notifications' && <NotificationsTab />}
      {tab === 'shell' && <ShellTab />}
    </Modal>
  );
}

function ProfilesTab() {
  const profiles = useStore((s) => s.app?.profiles) ?? [];
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <div>
      <div className="row-actions">
        <button className="btn small" disabled={busy} onClick={async () => { setBusy(true); await guard(() => api.rescan(), 'Profiles rescanned'); setBusy(false); }}><Icon name="refresh" size={13} /> Rescan</button>
        <button className="btn small" onClick={() => setAdding((v) => !v)}><Icon name="plus" size={13} /> Add manual profile</button>
      </div>
      {adding && <NewProfile onDone={() => setAdding(false)} />}
      <div className="ptable">
        {profiles.map((p) => <ProfileRow key={p.id} p={p} />)}
      </div>
    </div>
  );
}

function envToText(env: Record<string, string>) { return Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n'); }
function textToEnv(t: string) {
  const env: Record<string, string> = {};
  for (const l of t.split('\n')) { const i = l.indexOf('='); if (i > 0) env[l.slice(0, i).trim()] = l.slice(i + 1).trim(); }
  return env;
}

function ProfileRow({ p }: { p: Profile }) {
  const [name, setName] = useState(p.name);
  const [env, setEnv] = useState(envToText(p.env));
  const [open, setOpen] = useState(false);
  const [del, setDel] = useState(false);
  useEffect(() => setName(p.name), [p.name]);
  useEffect(() => setEnv(envToText(p.env)), [p.env]);
  const patch = (x: Partial<Profile>) => guard(() => api.patchProfile(p.id, x));
  return (
    <div className={`prow${p.hidden ? ' hidden' : ''}`} style={{ ['--pc' as string]: p.color }}>
      <div className="prow-main">
        <label className="color-pick" title="Colour">
          <input type="color" value={/^#[0-9a-f]{6}$/i.test(p.color) ? p.color : '#888888'} aria-label={`Colour for ${p.name}`} onChange={(e) => void patch({ color: e.target.value })} />
          <i style={{ background: p.color }} />
        </label>
        <input className="p-name" aria-label="Profile name" value={name} onChange={(e) => setName(e.target.value)} onBlur={() => name.trim() && name !== p.name && void patch({ name: name.trim() })} onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()} />
        <span className="muted p-tool">{toolLabel(p.tool)} · {p.source}</span>
        <span className="spacer" />
        {p.tool === 'claude' && (
          <label className="check" title="Install Claude Code hooks for accurate status"><input type="checkbox" checked={!!p.hooksInstalled} onChange={(e) => void guard(() => (e.target.checked ? api.installHooks(p.id) : api.uninstallHooks(p.id)), e.target.checked ? 'Hooks installed' : 'Hooks removed')} /> Hooks</label>
        )}
        <label className="check" title="Hide this profile and its sessions from the dashboard. Its sessions keep running."><input type="checkbox" checked={!!p.hidden} onChange={(e) => void patch({ hidden: e.target.checked })} /> Hide</label>
        <button className="icon-btn" aria-label={`Edit details for ${p.name}`} aria-expanded={open} onClick={() => setOpen((v) => !v)}><Icon name={open ? 'chevron' : 'chevronr'} /></button>
      </div>
      {open && (
        <div className="prow-more">
          <div className="swatches">{SWATCHES.map((c) => <button key={c} className={`sw${c === p.color ? ' on' : ''}`} style={{ background: c }} aria-label={`Use colour ${c}`} onClick={() => void patch({ color: c })} />)}</div>
          <div className="kv"><span>Command</span><code>{p.command} {p.args.join(' ')}</code></div>
          {p.configDir && <div className="kv"><span>Config dir</span><code>{p.configDir}</code></div>}
          {p.aliasName && <div className="kv"><span>Alias</span><code>{p.aliasName}</code></div>}
          <label className="field"><span className="field-label">Environment (KEY=value per line)</span>
            <textarea rows={3} className="mono" value={env} onChange={(e) => setEnv(e.target.value)} onBlur={() => envToText(p.env) !== env && void patch({ env: textToEnv(env) })} />
          </label>
          {p.source === 'manual' && <button className="btn small danger-ghost" onClick={() => setDel(true)}><Icon name="trash" size={13} /> Delete profile</button>}
        </div>
      )}
      {del && <ConfirmModal title="Delete profile?" confirmLabel="Delete" danger onConfirm={() => { setDel(false); void guard(() => api.deleteProfile(p.id), 'Profile deleted'); }} onCancel={() => setDel(false)}><p>Remove manual profile <strong>{p.name}</strong>?</p></ConfirmModal>}
    </div>
  );
}

function NewProfile({ onDone }: { onDone: () => void }) {
  const [name, setName] = useState('');
  const [tool, setTool] = useState<ToolKind>('claude');
  const [command, setCommand] = useState('claude');
  const [args, setArgs] = useState('');
  const [env, setEnv] = useState('');
  const [color, setColor] = useState(SWATCHES[Math.floor(Math.random() * SWATCHES.length)]);
  return (
    <div className="newprof">
      <div className="form-row">
        <label className="field grow"><span className="field-label">Name</span><input value={name} onChange={(e) => setName(e.target.value)} placeholder="Claude Client X" /></label>
        <label className="field"><span className="field-label">Tool</span>
          <select value={tool} onChange={(e) => { setTool(e.target.value as ToolKind); if (tool !== 'custom') setCommand(e.target.value === 'custom' ? '' : e.target.value); }}>
            {TOOLS.map((t) => <option key={t} value={t}>{toolLabel(t)}</option>)}
          </select>
        </label>
        <label className="field"><span className="field-label">Colour</span><input type="color" value={color} onChange={(e) => setColor(e.target.value)} /></label>
      </div>
      <div className="form-row">
        <label className="field grow"><span className="field-label">Command</span><input className="mono" value={command} onChange={(e) => setCommand(e.target.value)} /></label>
        <label className="field grow"><span className="field-label">Args</span><input className="mono" value={args} onChange={(e) => setArgs(e.target.value)} placeholder="--model opus" /></label>
      </div>
      <label className="field"><span className="field-label">Environment (KEY=value per line)</span><textarea rows={2} className="mono" value={env} onChange={(e) => setEnv(e.target.value)} placeholder="CLAUDE_CONFIG_DIR=/home/me/.claude-clientx" /></label>
      <div className="row-actions">
        <button className="btn primary small" disabled={!name.trim() || !command.trim()} onClick={() => void guard(() => api.createProfile({ name: name.trim(), tool, command: command.trim(), args: args.split(/\s+/).filter(Boolean), env: textToEnv(env), color, source: 'manual' }), 'Profile added').then(onDone)}>Add profile</button>
        <button className="btn small" onClick={onDone}>Cancel</button>
      </div>
    </div>
  );
}

function TemplatesTab() {
  const templates = useStore((s) => s.app?.templates) ?? [];
  const [editing, setEditing] = useState<Template | { id?: undefined; name: string; text: string } | null>(null);
  return (
    <div>
      <div className="row-actions"><button className="btn small" onClick={() => setEditing({ name: '', text: '' })}><Icon name="plus" size={13} /> New template</button></div>
      {editing && (
        <div className="newprof">
          <label className="field"><span className="field-label">Name</span><input data-autofocus value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} /></label>
          <label className="field"><span className="field-label">Text</span><textarea rows={4} value={editing.text} onChange={(e) => setEditing({ ...editing, text: e.target.value })} /></label>
          <div className="row-actions">
            <button className="btn primary small" disabled={!editing.name.trim() || !editing.text.trim()} onClick={() => void guard(() => (editing.id ? api.patchTemplate(editing.id, { name: editing.name, text: editing.text }) : api.createTemplate({ name: editing.name, text: editing.text })), 'Template saved').then(() => setEditing(null))}>Save</button>
            <button className="btn small" onClick={() => setEditing(null)}>Cancel</button>
          </div>
        </div>
      )}
      <div className="ptable">
        {!templates.length && <div className="empty small">No templates yet.</div>}
        {templates.map((t) => (
          <div key={t.id} className="prow"><div className="prow-main">
            <strong className="t-name">{t.name}</strong>
            <span className="muted t-text">{t.text}</span>
            <span className="spacer" />
            <button className="icon-btn" aria-label={`Edit ${t.name}`} onClick={() => setEditing(t)}><Icon name="edit" /></button>
            <button className="icon-btn" aria-label={`Delete ${t.name}`} onClick={() => void guard(() => api.deleteTemplate(t.id))}><Icon name="trash" /></button>
          </div></div>
        ))}
      </div>
    </div>
  );
}

function NotificationsTab() {
  const settings = useStore((s) => s.app?.settings);
  const [perm, setPerm] = useState(notificationPermission());
  if (!settings) return null;
  return (
    <div className="settings-list">
      <label className="check big"><input type="checkbox" checked={settings.sound} onChange={(e) => { void guard(() => api.patchSettings({ sound: e.target.checked })); if (e.target.checked) beep(); }} /> Play a sound when a session needs input or finishes</label>
      <label className="check big"><input type="checkbox" checked={settings.desktopNotifications} onChange={async (e) => {
        if (e.target.checked) setPerm(await askNotificationPermission());
        void guard(() => api.patchSettings({ desktopNotifications: e.target.checked }));
      }} /> Desktop notifications</label>
      <p className="muted">Browser permission: <strong>{perm}</strong>{perm === 'denied' ? ' — enable notifications for this site in your browser settings.' : perm === 'unsupported' ? ' — this browser does not support notifications.' : ''}</p>
      <p className="muted">Notifications fire for sessions you are not currently looking at (or when this tab is hidden). The tab title shows <code>(n) manydeck</code> for sessions waiting on you.</p>
      <button className="btn small" onClick={() => beep()}>Test sound</button>
    </div>
  );
}

function ShellTab() {
  const settings = useStore((s) => s.app?.settings);
  const app = useStore((s) => s.app);
  if (!settings) return null;
  return (
    <div className="settings-list">
      <label className="check big"><input type="checkbox" checked={settings.autoInstallHooks} onChange={(e) => void guard(() => api.patchSettings({ autoInstallHooks: e.target.checked }))} /> Auto-install Claude Code hooks on start (a backup of settings.json is kept)</label>
      <div className="card">
        <strong>Shell alias wrapping</strong>
        <p className="muted">Typing an alias like <code>claude-office</code> in any terminal runs it tracked inside manydeck. Adds one marked block to your shell rc files.</p>
        <div className="row-actions">
          {settings.shellWrapInstalled
            ? <button className="btn small" onClick={() => void guard(() => api.uninstallShellWrap(), 'Shell wrapping removed')}>Uninstall</button>
            : <button className="btn primary small" onClick={() => void guard(() => api.installShellWrap(), 'Shell wrapping installed — restart your shells')}>Install</button>}
          <span className="muted">{settings.shellWrapInstalled ? 'Installed' : 'Not installed'}</span>
        </div>
      </div>
      <p className="muted">manydeck {app?.version} · {String(app?.platform)} · {app?.tmuxAvailable ? 'tmux backend (sessions survive restarts)' : 'pty backend (sessions end with the server)'}</p>
    </div>
  );
}
