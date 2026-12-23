// 工作区文件：浏览、预览、选择、复制、移动、重命名、删除、新建文件夹、上传、下载。
// 面板打开时以当前对话的工作区为根目录；从「全部功能」打开时用默认工作区。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'

export const name = 'dsh-go-workspace-files'

const DEFAULT_ROOT = path.join(os.homedir(), 'workspace')
const MAX_LIST = 50
const MAX_TEXT = 4000
const MAX_IMAGE_RAW = 44 * 1024
const MAX_PICK_BYTES = 8 * 1024 * 1024
const COLS = 3
const MAX_SEND_FILES = 20
const MAX_SEND_DIR_REFS = 10
const MAX_SEND_DIR_DEPTH = 3
const MAX_EDIT_CHARS = 8000
const MAX_GREP_HITS = 40
const MAX_GREP_FILE = 512 * 1024
const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' }

let root = ''
let dir = ''
let sel = ''
let mode = 'list'
let message = ''
let sessionKey = ''
let sort = 'name'
let desc = false
let pending = null
let picked = []
let confirmAll = false
let filter = ''
let editBody = ''
let editOversize = false
let grepQuery = ''
let grepHits = []
let grepTruncated = false

const isEn = (locale) => String(locale || '').startsWith('en')
const tr = (locale, zh, en) => (isEn(locale) ? en : zh)

function fmtSize(bytes) {
  const n = Number(bytes) || 0
  if (n < 1024) return n + ' B'
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB'
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB'
  return (n / 1024 / 1024 / 1024).toFixed(1) + ' GB'
}

function fmtTime(ms) {
  const d = new Date(Number(ms) || Date.now())
  const q = (n) => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + q(d.getMonth() + 1) + '-' + q(d.getDate()) + ' ' + q(d.getHours()) + ':' + q(d.getMinutes())
}

function clip(text, max) {
  const s = String(text == null ? '' : text)
  return s.length > max ? s.slice(0, Math.max(1, max - 1)) + '…' : s
}

/** 相对 root 的绝对路径；越界返回 null。 */
function inside(rel) {
  if (!root) return null
  const baseDir = path.resolve(root)
  const target = path.resolve(baseDir, rel || '.')
  if (target !== baseDir && !target.startsWith(baseDir + path.sep)) return null
  return target
}

/** root 下的相对路径（展示与动作传参都用它）。 */
function relOf(abs) {
  const baseDir = path.resolve(root)
  const r = path.relative(baseDir, abs)
  return r === '' ? '' : r.split(path.sep).join('/')
}

function displayPath() {
  return '/' + String(dir || '').replace(/^\/+/, '')
}

function setMode(next) {
  mode = next || 'list'
  message = ''
}

function statOf(rel) {
  const abs = inside(rel)
  if (!abs) return null
  try { return fs.statSync(abs) } catch { return null }
}

function readDir(rel) {
  const abs = inside(rel)
  if (!abs) return { error: 'outside' }
  try {
    const names = fs.readdirSync(abs, { withFileTypes: true })
    const entries = names.map((d) => {
      const full = path.join(abs, d.name)
      let isDir = d.isDirectory()
      let size = 0
      let mtime = 0
      try {
        const st = fs.statSync(full)
        isDir = st.isDirectory()
        size = st.size
        mtime = st.mtimeMs
      } catch {}
      return { name: d.name, isDir: isDir, size: size, mtime: mtime, rel: relOf(full) }
    })
    entries.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name, 'zh') : a.isDir ? -1 : 1))
    return { entries: entries }
  } catch (e) {
    const code = e && e.code
    if (code === 'EACCES' || code === 'EPERM') return { error: 'denied' }
    if (code === 'ENOENT') return { error: 'gone' }
    return { error: 'read' }
  }
}

const SORTS = ['name', 'type', 'time', 'size']

/** 类型排序用的键：先扩展名，再名字。 */
function typeKey(e) {
  if (e.isDir) return '!文件夹 ' + e.name
  const ext = path.extname(e.name).toLowerCase()
  return (ext || '~ 无扩展名') + ' ' + e.name
}

function sortEntries(entries) {
  const key = SORTS.includes(sort) ? sort : 'name'
  const rank = (a, b) => {
    if (key !== 'type' && a.isDir !== b.isDir) return a.isDir ? -1 : 1
    let r = 0
    if (key === 'time') r = (a.mtime || 0) - (b.mtime || 0)
    else if (key === 'size') r = (a.size || 0) - (b.size || 0)
    else if (key === 'type') r = typeKey(a).localeCompare(typeKey(b), 'zh')
    if (r === 0 || key === 'name') r = a.name.localeCompare(b.name, 'zh')
    return desc ? -r : r
  }
  return entries.slice().sort(rank)
}

/** 等宽按钮网格：手机窄屏上 row 会折成一列，只有 grid 能稳定多列。 */
function actionGrid(locale, buttons) {
  const items = buttons.map((it) => ({ type: 'actions', items: [it] }))
  if (items.length === 0) return { type: 'stack', children: [] }
  if (items.length === 1) return items[0]
  return { type: 'grid', columns: COLS, children: items }
}

function btn(locale, zh, en, action, icon, primary) {
  return { label: tr(locale, zh, en), action: action, icon: icon, style: primary ? 'primary' : 'plain' }
}

function sortRow(caps) {
  const locale = caps && caps.locale
  const mark = (k, zh, en) => (sort === k ? (desc ? tr(locale, zh + '↓', en + '↓') : tr(locale, zh + '↑', en + '↑')) : tr(locale, zh, en))
  const one = (k, zh, en, icon) => {
    const on = sort === k
    return { label: mark(k, zh, en), action: 'sort-' + k, icon: icon, style: 'plain' }
  }
  return actionGrid(locale, [
    one('name', '名称', 'Name', 'list'),
    one('type', '类型', 'Type', 'document'),
    one('time', '时间', 'Time', 'clock'),
    one('size', '大小', 'Size', 'chart')
  ]);
}

function topGrid(caps) {
  const locale = caps && caps.locale
  const b = (zh, en, action, icon, primary) => btn(locale, zh, en, action, icon, primary)
  if (mode === 'copy' || mode === 'move') {
    return actionGrid(locale, [
      b(mode === 'copy' ? '复制到这里' : '移动到这里', 'Paste here', 'paste-here', 'check'),
      b('上级', 'Up', 'up', 'reply'),
      b('取消', 'Cancel', 'cancel-op', 'reply'),
      b('刷新', 'Refresh', 'refresh', 'refresh')
    ]);
  }
  if (mode === 'select') {
    if (picked.length === 0) {
      return actionGrid(locale, [
        b('退出选择', 'Done', 'cancel-select', 'reply'),
        b('全选', 'All', 'select-all', 'check'),
        b('上级', 'Up', 'up', 'reply'),
        b('刷新', 'Refresh', 'refresh', 'refresh')
      ]);
    }
    const items = picked.length === 1
      ? [
        b('发给模型', 'Send', 'send-files', 'send'),
        b('复制', 'Copy', 'copy-start', 'copy'),
        b('移动', 'Move', 'move-start', 'fork'),
        b('重命名', 'Rename', 'rename', 'edit'),
        b('删除', 'Delete', 'delete', 'delete'),
        b('取消选择', 'Clear', 'clear-select', 'reply')
      ]
      : [
        b('发给 ' + picked.length + ' 项', 'Send ' + picked.length, 'send-files', 'send'),
        b('复制 ' + picked.length + ' 项', 'Copy', 'copy-start', 'copy'),
        b('移动 ' + picked.length + ' 项', 'Move', 'move-start', 'fork'),
        b('删除 ' + picked.length + ' 项', 'Delete', 'delete', 'delete'),
        b('取消选择', 'Clear', 'clear-select', 'reply')
      ]
    return actionGrid(locale, items)
  }
  if (mode === 'rename-pick') {
    return actionGrid(locale, [
      b('取消', 'Cancel', 'cancel-rename-pick', 'reply'),
      b('上级', 'Up', 'up', 'reply'),
      b('刷新', 'Refresh', 'refresh', 'refresh')
    ]);
  }
  return actionGrid(locale, [
    b('上传', 'Upload', 'pick', 'add'),
    b(filter ? '筛选中' : '筛选', filter ? 'Filtered' : 'Filter', 'filter', 'search'),
    b('搜内容', 'Grep', 'grep', 'code'),
    b('新建', 'New', 'mkdir', 'folder'),
    b('重命名', 'Rename', 'rename-pick', 'edit'),
    b('选择', 'Select', 'select', 'check'),
    b('上级', 'Up', 'up', 'reply'),
    b('刷新', 'Refresh', 'refresh', 'refresh'),
    b('返回', 'Home', 'root', 'home')
  ]);
}

function listView(caps) {
  const locale = caps && caps.locale
  const res = readDir(dir)
  if (res.error === 'outside') {
    dir = ''
    return listView(caps);
  }
  const children = [];
  children.push({ type: 'text', text: displayPath(), style: { size: 'title', weight: 'bold' } });
  children.push({ type: 'text', text: root || DEFAULT_ROOT, tone: 'muted', style: { size: 'caption' } });
  if (res.error) {
    const why = res.error === 'denied' ? tr(locale, '这个目录没有权限读。', 'No permission to read this folder.')
      : res.error === 'gone' ? tr(locale, '这个目录已经不在了。', 'That folder is gone.')
      : tr(locale, '读目录失败，稍后再试。', 'Could not read the folder.');
    children.push({ type: 'callout', text: why, tone: 'warn' });
    children.push({ type: 'actions', items: [{ label: tr(locale, '回到根目录', 'Back to root'), action: 'root', icon: 'home' }] });
    return { v: 2, type: 'stack', title: tr(locale, '工作区文件', 'Workspace files'), children: children };
  }
  if (mode === 'copy' || mode === 'move') {
    const rels = pending && Array.isArray(pending.rels) ? pending.rels : []
    const what = rels.length === 0 ? '' : rels.length === 1 ? path.posix.basename(rels[0]) : rels.length + ' 项'
    children.push({ type: 'callout', text: tr(locale, '把「' + what + '」放进哪个文件夹？', 'Where should "' + what + '" go?'), tone: 'info' });
  } else if (mode === 'rename-pick') {
    children.push({
      type: 'callout',
      text: tr(locale, '点要改名的文件或文件夹。', 'Tap the file or folder you want to rename.'),
      tone: 'info'
    });
  } else if (mode === 'select') {
    children.push({
      type: 'callout',
      text: picked.length === 0
        ? tr(locale, '点条目可以多选，选完可以发给模型、复制、移动或删除。', 'Tap items to select several, then send them to the model, copy, move or delete.')
        : tr(locale, '已选中 ' + picked.length + ' 项', 'Selected ' + picked.length),
      tone: 'info'
    });
  }
  if (message) children.push({ type: 'callout', text: clip(message, 120), tone: 'good' });
  children.push(topGrid(caps));
  const entries = sortEntries(res.entries);
  if (entries.length > 1) {
    children.push(sortRow(caps));
    children.push({ type: 'text', text: tr(locale, '再点一次同一个键就换个方向。', 'Tap the same key again to flip the order.'), tone: 'muted', style: { size: 'caption' } });
  }
  const shown = filter === ''
    ? entries
    : entries.filter((e) => e.name.toLowerCase().includes(filter.toLowerCase()));
  if (filter !== '') {
    children.push({ type: 'text', text: tr(locale, '筛选「' + clip(filter, 30) + '」：' + shown.length + ' 项', 'Filter "' + clip(filter, 30) + '": ' + shown.length), tone: 'muted', style: { size: 'caption' } });
  }
  if (shown.length === 0) {
    children.push({ type: 'emptyState', title: filter !== '' ? tr(locale, '没有匹配的文件', 'No matching items') : tr(locale, '这个目录是空的', 'This folder is empty'), message: filter !== '' ? tr(locale, '换个关键词，或清除筛选。', 'Try another keyword or clear the filter.') : tr(locale, '可以上传文件，或者新建一个文件夹。', 'Upload a file or make a folder.'), icon: filter !== '' ? 'search' : 'folder-open' });
  } else {
    children.push({
      type: 'list',
      items: shown.slice(0, MAX_LIST).map((e) => {
        let action = { id: 'open', args: { rel: e.rel } };
        if (mode === 'select') action = { id: 'pick-item', args: { rel: e.rel } };
        else if (mode === 'copy' || mode === 'move') action = { id: 'nav', args: { rel: e.rel } };
        else if (mode === 'rename-pick') action = { id: 'pick-rename', args: { rel: e.rel } };
        const on = mode === 'select' && picked.includes(e.rel);
        return {
          title: (on ? '✓ ' : '') + clip(e.name, 40),
          subtitle: e.isDir ? tr(locale, '文件夹', 'Folder') : fmtTime(e.mtime),
          trailing: e.isDir ? '' : fmtSize(e.size),
          icon: e.isDir ? 'folder' : 'document',
          action: action
        };
      })
    });
    if (shown.length > MAX_LIST) children.push({ type: 'text', text: tr(locale, '只列前 ' + MAX_LIST + ' 项，共 ' + shown.length + ' 项。', 'First ' + MAX_LIST + ' of ' + shown.length + ' entries.'), tone: 'muted', style: { size: 'caption' } });
  }
  return { v: 2, type: 'stack', title: tr(locale, '工作区文件', 'Workspace files'), children: children };
}

/** 目录内文本搜索结果页。 */
function grepView(caps) {
  const locale = caps && caps.locale
  const children = [
    { type: 'text', text: displayPath(), style: { size: 'title', weight: 'bold' } },
    { type: 'callout', text: tr(locale, '搜索「' + clip(grepQuery, 30) + '」：' + grepHits.length + ' 处', 'Search "' + clip(grepQuery, 30) + '": ' + grepHits.length + ' hits'), tone: 'info' }
  ];
  if (grepTruncated) children.push({ type: 'text', text: tr(locale, '结果太多，只列前 ' + MAX_GREP_HITS + ' 处，或缩小搜索范围。', 'Too many hits; showing the first ' + MAX_GREP_HITS + '.'), tone: 'muted', style: { size: 'caption' } });
  if (grepHits.length === 0) {
    children.push({ type: 'emptyState', title: tr(locale, '没搜到', 'No matches'), message: tr(locale, '换个词，或换个目录再搜。', 'Try another keyword or folder.'), icon: 'search' });
  } else {
    children.push({
      type: 'list',
      items: grepHits.map((h) => ({
        title: clip(h.rel, 60),
        subtitle: tr(locale, '第 ' + h.line + ' 行：', 'Line ' + h.line + ': ') + clip(h.text, 60),
        icon: 'document',
        action: { id: 'grep-open', args: { rel: h.rel } }
      }))
    });
  }
  children.push(actionGrid(locale, [
    btn(locale, '再搜一次', 'Search again', 'grep', 'search'),
    btn(locale, '返回', 'Back', 'grep-back', 'reply')
  ]));
  return { v: 2, type: 'stack', title: tr(locale, '搜索内容', 'Search content'), children: children };
}

/** 批量删除的确认页。 */
function removeAllView(caps) {
  const locale = caps && caps.locale
  const names = picked.map((r) => path.posix.basename(r))
  const shown = names.slice(0, 10).map((n) => '· ' + clip(n, 30))
  if (names.length > 10) shown.push('…还有 ' + (names.length - 10) + ' 项')
  return {
    v: 2,
    type: 'stack',
    title: tr(locale, '删除 ' + picked.length + ' 项', 'Delete ' + picked.length),
    children: [
      { type: 'callout', text: tr(locale, '删除后不能恢复。要删的有：', 'Deleting cannot be undone. Items:'), tone: 'warn' },
      { type: 'text', text: shown.join('\n'), style: { size: 'caption' } },
      {
        type: 'actions',
        items: [
          btn(locale, '确认删除', 'Delete', 'confirm-delete-all', 'delete', false),
          btn(locale, '取消', 'Cancel', 'cancel', 'reply')
        ]
      }
    ]
  }
}

function itemView(caps) {
  const locale = caps && caps.locale
  const abs = inside(sel);
  if (!abs) {
    setMode('list');
    return listView(caps);
  }
  const st = statOf(sel);
  const name = clip(path.basename(abs), 60);
  if (!st) {
    return { v: 2, type: 'stack', title: tr(locale, '条目', 'Item'), children: [
      { type: 'text', text: name, style: { size: 'title', weight: 'bold' } },
      { type: 'callout', text: tr(locale, '这个条目已经不在了。', 'That item is gone.'), tone: 'warn' },
      { type: 'actions', items: [btn(locale, '返回', 'Back', 'back', 'reply', false)] }
    ] };
  }
  const isDir = st.isDirectory();
  const children = [
    { type: 'text', text: name, style: { size: 'title', weight: 'bold' } },
    { type: 'keyValue', items: [['路径', '/' + sel], [isDir ? '类型' : '大小', isDir ? tr(locale, '文件夹', 'Folder') : fmtSize(st.size)], ['修改', fmtTime(st.mtimeMs)]] }
  ];
  if (!isDir) {
    const ext = path.extname(abs).toLowerCase();
    const imageExt = ['.png', '.jpg', '.jpeg', '.webp', '.gif'];
    const textExt = ['.txt', '.md', '.markdown', '.json', '.jsonl', '.csv', '.tsv', '.py', '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.html', '.htm', '.css', '.scss', '.less', '.vue', '.yml', '.yaml', '.sh', '.bash', '.zsh', '.toml', '.ini', '.cfg', '.conf', '.env', '.log', '.xml', '.sql', '.kt', '.java', '.c', '.h', '.cpp', '.hpp', '.go', '.rs', '.rb', '.php', '.swift', '.m', '.gradle', '.dockerfile', '.gitignore', '.gitattributes', '.editorconfig', '.nosvn'];
    if (imageExt.includes(ext) && st.size <= MAX_IMAGE_RAW) {
      try {
        const b64 = fs.readFileSync(abs).toString('base64');
        const mime = ext === '.png' ? 'image/png' : ext === '.gif' ? 'image/gif' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
        children.push({ type: 'image', src: 'data:' + mime + ';base64,' + b64, alt: name });
      } catch {
        children.push({ type: 'text', text: tr(locale, '图片读不出来。', 'Could not read the image.'), tone: 'muted' });
      }
    } else if (textExt.includes(ext) || st.size <= 64 * 1024) {
      try {
        const raw = fs.readFileSync(abs, 'utf8');
        const body = raw.length > MAX_TEXT ? raw.slice(0, MAX_TEXT) + '\n…' : raw;
        children.push({ type: 'codeBlock', code: body, language: ext.replace('.', '') || 'text' });
        if (raw.length > MAX_TEXT) children.push({ type: 'text', text: tr(locale, '只显示前 ' + MAX_TEXT + ' 个字符。', 'Showing the first ' + MAX_TEXT + ' characters.'), tone: 'muted', style: { size: 'caption' } });
        if (raw.length <= MAX_EDIT_CHARS) editOversize = false;
      } catch {
        editOversize = true;
        children.push({ type: 'text', text: tr(locale, '不是文本文件，可以下载看。', 'Not a text file; download it instead.'), tone: 'muted' });
      }
    } else {
      editOversize = true;
      children.push({ type: 'text', text: tr(locale, '这种文件不在这里预览，可以下载看。', 'No preview here; download it instead.'), tone: 'muted' });
    }
  }
  if (message) children.push({ type: 'callout', text: clip(message, 120), tone: 'warn' });
  if (mode === 'delete') {
    children.push({ type: 'callout', text: tr(locale, '删除后不能恢复，确定删掉这个' + (isDir ? '文件夹' : '文件') + '吗？', 'Deleting cannot be undone. Delete this ' + (isDir ? 'folder' : 'file') + '?'), tone: 'warn' });
    children.push({ type: 'actions', items: [
      btn(locale, '确认删除', 'Delete', 'confirm-delete', 'delete', false),
      btn(locale, '取消', 'Cancel', 'cancel', 'reply')
    ] });
  } else {
    const buttons = [];
    buttons.push(btn(locale, '发给模型', 'Send', 'send-files', 'send', false));
    if (!isDir) {
      buttons.push(btn(locale, '编辑', 'Edit', 'edit', 'write'));
      buttons.push(btn(locale, '下载', 'Save', 'download', 'downloads'));
    }
    buttons.push(btn(locale, '复制', 'Copy', 'copy-start', 'copy', isDir));
    buttons.push(btn(locale, '移动', 'Move', 'move-start', 'fork'));
    buttons.push(btn(locale, '重命名', 'Rename', 'rename', 'edit'));
    buttons.push(btn(locale, '删除', 'Delete', 'delete', 'delete'));
    buttons.push(btn(locale, '返回', 'Back', 'back', 'reply'));
    children.push(actionGrid(locale, buttons));
  }
  return { v: 2, type: 'stack', title: tr(locale, '条目', 'Item'), children: children };
}

function formView(caps) {
  const locale = caps && caps.locale
  const renaming = mode === 'rename';
  const filtering = mode === 'filter';
  const editing = mode === 'edit';
  const grepping = mode === 'grep-form';
  const children = [];
  if (message) children.push({ type: 'callout', text: clip(message, 120), tone: 'warn' });
  if (!filtering && !editing && !grepping) children.push({ type: 'text', text: displayPath(), tone: 'muted', style: { size: 'caption' } });
  if (editing) children.push({ type: 'text', text: clip(path.basename(sel || ''), 60), style: { size: 'title', weight: 'bold' } });
  if (grepping) children.push({ type: 'text', text: displayPath() + tr(locale, '（含子目录）', ' (including subfolders)'), tone: 'muted', style: { size: 'caption' } });
  children.push({
    type: 'form',
    submit: { id: grepping ? 'do-grep' : editing ? 'do-edit' : filtering ? 'do-filter' : renaming ? 'do-rename' : 'do-mkdir', args: {} },
    submitLabel: grepping ? tr(locale, '搜索', 'Search') : editing ? tr(locale, '保存', 'Save') : filtering ? tr(locale, '筛选', 'Filter') : renaming ? tr(locale, '重命名', 'Rename') : tr(locale, '创建', 'Create'),
    children: editing
      ? [{
          type: 'textField',
          label: tr(locale, '文件内容', 'File content'),
          bind: 'data.body',
          value: editBody,
          maxLength: MAX_EDIT_CHARS,
          maxLines: 8,
          multiline: true,
          placeholder: tr(locale, '编辑后点保存', 'Edit and tap Save')
        }]
      : [{
          type: 'textField',
          label: grepping ? tr(locale, '要找的文字', 'Text to find') : filtering ? tr(locale, '名字包含', 'Name contains') : renaming ? tr(locale, '新名字', 'New name') : tr(locale, '文件夹名字', 'Folder name'),
          bind: 'data.name',
          value: grepping ? grepQuery : filtering ? filter : renaming ? path.basename(sel || '') : '',
          maxLength: 120,
          placeholder: grepping ? tr(locale, '在当前目录及子目录里找', 'Search here and subfolders') : filtering ? tr(locale, '留空清除筛选', 'Blank to clear') : renaming ? tr(locale, '改个名字', 'A new name') : tr(locale, '比如 notes', 'For example notes')
        }]
  });
  const extras = [];
  if (filtering && filter !== '') extras.push(btn(locale, '清除筛选', 'Clear', 'clear-filter', 'clear'));
  extras.push(btn(locale, '取消', 'Cancel', 'cancel', 'reply'));
  children.push({ type: 'actions', items: extras });
  return { v: 2, type: 'stack', title: grepping ? tr(locale, '搜索内容', 'Search content') : editing ? tr(locale, '编辑文件', 'Edit file') : filtering ? tr(locale, '筛选文件', 'Filter files') : renaming ? tr(locale, '重命名', 'Rename') : tr(locale, '新建文件夹', 'New folder'), children: children };
}

/** 表单提交值：App 放在 value.values / value.fields 里，键是 data.name / data.body。 */
function formText(event, bind) {
  const want = bind || 'data.name';
  const v = event && event.value;
  const maps = [v && v.values, v && v.fields, v && v.data, v];
  for (const map of maps) {
    if (!map || typeof map !== 'object') continue;
    if (typeof map[want] === 'string') return want === 'data.body' ? map[want] : map[want].trim();
    for (const k of Object.keys(map)) {
      const val = map[k];
      if (typeof val !== 'string') continue;
      if (want === 'data.body' ? (k === 'data.body' || k.endsWith('.body') || k === 'body') : (k === 'data.name' || k.endsWith('.name') || k === 'name')) {
        return want === 'data.body' ? val : val.trim();
      }
    }
  }
  return '';
}

function argOf(event, key) {
  const v = event && event.value;
  const maps = [v, v && v.args, v && v.value];
  for (const map of maps) {
    if (map && typeof map === 'object' && map[key] !== undefined) return map[key];
  }
  return undefined;
}

function exportDir() {
  const dirs = ['/sdcard/Download/DSH-Go', path.join(os.homedir(), 'Downloads', 'DSH-Go')];
  for (const d of dirs) {
    try {
      if (d.indexOf('/sdcard') === 0 && !fs.existsSync('/sdcard')) continue;
      fs.mkdirSync(d, { recursive: true });
      return d;
    } catch {}
  }
  return null;
}

function safeName(name) {
  const bad = /[\\/:*?\"<>|\u0000-\u001f]+/g;
  const base = path.basename(String(name || 'file')).replace(bad, '-').trim();
  return (base || 'file').slice(0, 80);
}

/** 源和目标是否同一个位置，或者目标在源里面（复制文件夹到自身子目录会无限递归）。 */
function badTarget(srcRel, destRel) {
  const a = path.resolve(inside(srcRel) || '/');
  const b = path.resolve(inside(destRel) || '/');
  if (a === b) return 'same';
  if (b.startsWith(a + path.sep)) return 'inside';
  return '';
}

/** 真正的复制/移动；跨设备时 rename 会 EXDEV，退回「复制再删除」。 */
function transfer(op, srcRel, destRel) {
  const src = inside(srcRel);
  const dest = inside(destRel);
  if (!src || !dest) return 'outside';
  if (fs.existsSync(dest)) return 'exists';
  try {
    if (op === 'copy') {
      fs.cpSync(src, dest, { recursive: true, errorOnExist: true, force: false, dereference: false });
      return '';
    }
    try {
      fs.renameSync(src, dest);
    } catch (e) {
      if (e && e.code === 'EXDEV') {
        fs.cpSync(src, dest, { recursive: true, errorOnExist: true, force: false, dereference: false });
        fs.rmSync(src, { recursive: true, force: true });
      } else {
        throw e;
      }
    }
    return '';
  } catch (e) {
    const code = e && e.code;
    if (code === 'EACCES' || code === 'EPERM') return 'denied';
    if (code === 'ENOSPC') return 'space';
    return 'failed';
  }
}

function isAttachmentError(error) {
  const code = error && error.code;
  if (code === 'session/attachment-invalid') return true;
  return /attachment|image/i.test(String((error && error.message) || ''));
}

export function apply(ctx) {
  ctx.inject(['dshGo'], (c) => {
    const dshGo = c.dshGo;
    if (!dshGo) return;

    const cwdOf = (scope) => {
      const id = scope && scope.sessionId;
      if (typeof id !== 'string' || id === '') return undefined;
      try {
        const sessions = c.get('sessions');
        const session = sessions && typeof sessions.get === 'function' ? sessions.get(id) : undefined;
        const cwd = session && session.header && session.header.cwd;
        return typeof cwd === 'string' && cwd.charAt(0) === '/' ? cwd : undefined;
      } catch {
        return undefined;
      }
    };

    const ensureRoot = (scope) => {
      const key = (scope && scope.sessionId) || '';
      const cwd = cwdOf(scope) || DEFAULT_ROOT;
      if (root === '') {
        // 第一次进来只补根目录，不要把动作刚设好的状态清掉。
        sessionKey = key;
        root = cwd;
      } else if (key !== sessionKey) {
        sessionKey = key;
        root = cwd;
        dir = '';
        sel = '';
        mode = 'list';
        message = '';
        pending = null;
      }
      return root;
    };

    const build = (caps) => {
      if (mode === 'grep') return grepView(caps);
      if (mode === 'remove-all') return removeAllView(caps);
      if (mode === 'rename' || mode === 'mkdir' || mode === 'filter' || mode === 'edit' || mode === 'grep-form') return formView(caps);
      if (mode === 'view' || mode === 'delete') return itemView(caps);
      return listView(caps);
    };

    const note = (text) => {
      message = text;
      return { toast: text, refresh: true };
    };

    /** 目录引用 + 展开目录内文件（1+2 组合），带层数与数量保护。 */
    const prepareSend = (rels) => {
      const items = [];
      const dirRefs = [];
      let folders = 0;
      let truncated = 0;
      const walk = (rel, depth) => {
        const abs = inside(rel);
        if (!abs) return 'outside';
        let st;
        try { st = fs.statSync(abs); } catch { return 'gone' }
        if (st.isDirectory()) {
          if (depth > MAX_SEND_DIR_DEPTH) { truncated++; return '' }
          const rd = readDir(rel);
          if (rd.error) return rd.error === 'gone' ? 'gone' : 'read';
          const names = sortEntries(rd.entries);
          for (const e of names) {
            if (items.length + dirRefs.length >= MAX_SEND_FILES) { truncated++; break }
            const err = walk(e.rel, depth + 1);
            if (err) return err;
          }
        } else {
          if (items.length >= MAX_SEND_FILES) { truncated++; return '' }
          items.push({ rel: rel, abs: abs, name: path.basename(abs), size: st.size });
        }
        return '';
      };
      for (const rel of rels) {
        const abs = inside(rel);
        if (!abs) return { error: 'outside' };
        const st = statOf(rel);
        if (!st) return { error: 'gone' };
        if (st.isDirectory()) {
          folders++;
          if (dirRefs.length >= MAX_SEND_DIR_REFS) { truncated++; continue }
          dirRefs.push({ rel: rel, abs: abs, name: path.basename(abs) });
          const err = walk(rel, 0);
          if (err) return { error: err };
        } else {
          if (items.length >= MAX_SEND_FILES) { truncated++; continue }
          items.push({ rel: rel, abs: abs, name: path.basename(abs), size: st.size });
        }
      }
      return { items: items, dirs: dirRefs, folders: folders, truncated: truncated };
    };

    const fileRef = (item) => {
      // 与引擎的 @path / @"path with spaces" 语法保持一致；含引号或控制字符时退回普通路径。
      if (/[\u0000-\u001f\u007f-\u009f"]/.test(item.abs)) return item.abs;
      if (/\s/.test(item.abs)) return '@"' + item.abs + '"';
      return '@' + (item.dir ? item.abs + '/' : item.abs);
    };

    const textFor = (prepared, locale) => {
      const items = prepared.items || [];
      const dirs = prepared.dirs || [];
      const head = dirs.length > 0 && items.length === 0
        ? tr(locale, '请查看这个文件夹：', 'Please look at this folder:')
        : dirs.length > 0 && items.length > 0
          ? tr(locale, '请查看这些文件夹和文件：', 'Please look at these folders and files:')
          : items.length === 1
            ? tr(locale, '请查看这个文件：', 'Please look at this file:')
            : tr(locale, '请查看这些文件：', 'Please look at these files:');
      const refs = dirs.concat(items).map(fileRef);
      if (prepared.truncated > 0) {
        refs.push('\n' + tr(locale, '（还有 ' + prepared.truncated + ' 项未展开，可按目录路径继续查看）',
          '(…and ' + prepared.truncated + ' more not expanded; follow the folder path)'));
      }
      return head + '\n' + refs.join('\n');
    };

    const buildImageParts = async (items) => {
      let limits = {};
      try {
        const attachments = c.get('attachments');
        if (attachments && attachments.imageLimits) limits = attachments.imageLimits;
      } catch {}
      const maxImages = Number(limits.maxImagesPerMessage) || 4;
      const maxBytes = Number(limits.maxImageBytes) || 8 * 1024 * 1024;
      const maxTotal = Number(limits.maxMessageImageBytes) || 16 * 1024 * 1024;
      const allowed = Array.isArray(limits.mediaTypes) && limits.mediaTypes.length > 0
        ? limits.mediaTypes
        : ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
      const parts = [];
      let total = 0;
      for (const item of items) {
        if (parts.length >= maxImages) break;
        const mediaType = IMAGE_TYPES[path.extname(item.abs).toLowerCase()];
        if (!mediaType || !allowed.includes(mediaType)) continue;
        if (item.size <= 0 || item.size > maxBytes || total + item.size > maxTotal) continue;
        try {
          const buf = await fs.promises.readFile(item.abs);
          if (buf.length === 0 || buf.length > maxBytes || total + buf.length > maxTotal) continue;
          parts.push({ type: 'image', mediaType: mediaType, data: buf.toString('base64'), name: item.name });
          total += buf.length;
        } catch {}
      }
      return parts;
    };

    const sendFiles = async (scope, prepared, locale, signal) => {
      let controller;
      try { controller = c.get('sessionController'); } catch {}
      if (!controller || typeof controller.prompt !== 'function') {
        throw Object.assign(new Error('sessionController is unavailable'), { code: 'no-controller' });
      }
      const sig = signal || new AbortController().signal;
      const images = await buildImageParts(prepared.items || []);
      const text = textFor(prepared, locale);
      const request = (content) => ({
        requestId: randomUUID(),
        sessionId: scope.sessionId,
        mode: 'queue',
        content: content
      });
      try {
        await controller.prompt(request([{ type: 'text', text: text }].concat(images)), sig);
        return { images: images.length, retried: false };
      } catch (error) {
        if (images.length === 0 || sig.aborted || !isAttachmentError(error)) throw error;
        await controller.prompt(request([{ type: 'text', text: text }]), sig);
        return { images: 0, retried: true };
      }
    };

    const sendErrorText = (error, locale, signal) => {
      if (signal && signal.aborted) return tr(locale, '发送取消了', 'Sending cancelled');
      const code = error && error.code;
      if (code === 'no-controller') return tr(locale, '发送功能不可用', 'Sending is unavailable');
      if (code === 'session/not-found') return tr(locale, '先点开这个对话再发', 'Open this chat first');
      return tr(locale, '没发出去，稍后再试', 'Could not send; try again');
    };

    dshGo.panel('files', {
      view: (scope, caps) => {
        ensureRoot(scope);
        return build(caps);
      },
      data: (scope, emit) => {
        ensureRoot(scope);
        emit({ name: mode === 'filter' ? filter : mode === 'rename' ? path.basename(sel || '') : mode === 'grep-form' ? grepQuery : '', body: mode === 'edit' ? editBody : '', path: displayPath() });
        return () => {};
      },
      actions: {
        // 普通浏览：文件夹进入，文件看详情
        open: (scope, event) => {
          ensureRoot(scope);
          const rel = String(argOf(event, 'rel') || '');
          const st = statOf(rel);
          if (!st) return { toast: '这个条目已经不在了' };
          if (st.isDirectory()) {
            dir = rel;
            sel = '';
            picked = [];
            filter = '';
            setMode('list');
            return { refresh: true };
          }
          sel = rel;
          setMode('view');
          return { refresh: true };
        },
        // 复制/移动挑目标时，只进入文件夹
        nav: (scope, event) => {
          ensureRoot(scope);
          const rel = String(argOf(event, 'rel') || '');
          const st = statOf(rel);
          if (!st) return { toast: '这个条目已经不在了' };
          if (!st.isDirectory()) return { toast: '只能进文件夹' };
          dir = rel;
          return { refresh: true };
        },
        'pick-item': (scope, event) => {
          ensureRoot(scope);
          const rel = String(argOf(event, 'rel') || '');
          if (rel === '') return { toast: '没认出这个条目' }
          picked = picked.includes(rel) ? picked.filter((x) => x !== rel) : picked.concat([rel])
          sel = picked.length > 0 ? picked[0] : ''
          message = ''
          return { refresh: true };
        },
        'select-all': () => {
          const res = readDir(dir)
          if (res.error) return { toast: '这个目录读不了' }
          const all = res.entries.map((e) => e.rel)
          picked = picked.length === all.length ? [] : all
          sel = picked.length > 0 ? picked[0] : ''
          return { refresh: true };
        },
        'clear-select': () => {
          picked = []
          sel = ''
          return { refresh: true };
        },
        select: () => {
          setMode('select');
          return { refresh: true };
        },
        'cancel-select': () => {
          picked = [];
          sel = '';
          setMode('list');
          return { refresh: true };
        },
        'copy-start': () => {
          if (picked.length === 0) return { toast: '先选一个条目' };
          pending = { op: 'copy', rels: picked.slice() };
          setMode('copy');
          return { refresh: true };
        },
        'move-start': () => {
          if (picked.length === 0) return { toast: '先选一个条目' };
          pending = { op: 'move', rels: picked.slice() };
          setMode('move');
          return { refresh: true };
        },
        'paste-here': (scope) => {
          ensureRoot(scope);
          if (!pending || !Array.isArray(pending.rels) || pending.rels.length === 0) return note('没有要搬的东西');
          const op = pending.op;
          const verb = op === 'copy' ? '复制' : '移动';
          const srcRels = pending.rels.slice();
          pending = null;
          sel = '';
          picked = [];
          setMode('list');
          let ok = 0;
          let exists = 0;
          let same = 0;
          let inside = 0;
          let denied = 0;
          let other = 0;
          for (const srcRel of srcRels) {
            const name = path.posix.basename(srcRel);
            const destRel = dir === '' ? name : dir + '/' + name;
            const bad = badTarget(srcRel, destRel);
            if (bad === 'same') { same++; continue; }
            if (bad === 'inside') { inside++; continue; }
            const err = transfer(op, srcRel, destRel);
            if (err === '') ok++;
            else if (err === 'exists') exists++;
            else if (err === 'denied' || err === 'space') denied++;
            else other++;
          }
          if (ok > 0 && exists === 0 && same === 0 && inside === 0 && denied === 0 && other === 0) {
            return note('已' + verb + ' ' + ok + ' 项到 ' + displayPath());
          }
          if (ok === 0) {
            if (exists > 0) return note('目标目录已有同名条目，没动');
            if (inside > 0) return note('不能把文件夹放进自己里面');
            if (same > 0) return note('已经在这个目录了');
            return note(verb + '失败，看看权限');
          }
          const skip = exists + same + inside + denied + other;
          return note('已' + verb + ' ' + ok + ' 项，跳过 ' + skip + ' 项');
        },
        'cancel-op': () => {
          pending = null;
          setMode('list');
          return { refresh: true };
        },
        up: (scope) => {
          ensureRoot(scope);
          if (dir === '') return { toast: '已经在根目录了' };
          const parts = dir.split('/');
          parts.pop();
          dir = parts.join('/');
          filter = '';
          if (mode === 'select') sel = '';
          return { refresh: true };
        },
        root: () => {
          dir = '';
          sel = '';
          filter = '';
          setMode('list');
          return { refresh: true };
        },
        'sort-name': () => {
          if (sort === 'name') desc = !desc; else { sort = 'name'; desc = false }
          return { refresh: true };
        },
        'sort-type': () => {
          if (sort === 'type') desc = !desc; else { sort = 'type'; desc = false }
          return { refresh: true };
        },
        'sort-time': () => {
          if (sort === 'time') desc = !desc; else { sort = 'time'; desc = true }
          return { refresh: true };
        },
        'sort-size': () => {
          if (sort === 'size') desc = !desc; else { sort = 'size'; desc = true }
          return { refresh: true };
        },
        refresh: () => {
          const keep = ['view', 'delete', 'rename', 'rename-pick', 'mkdir', 'copy', 'move', 'select', 'remove-all', 'filter', 'edit', 'grep-form', 'grep'];
          setMode(keep.includes(mode) ? mode : 'list');
          const d = new Date();
          const q = (n) => String(n).padStart(2, '0');
          return { refresh: true, toast: '已刷新 ' + q(d.getHours()) + ':' + q(d.getMinutes()) + ':' + q(d.getSeconds()) };
        },
        back: () => {
          sel = '';
          pending = null;
          picked = [];
          confirmAll = false;
          setMode('list');
          return { refresh: true };
        },
        cancel: () => {
          setMode((mode === 'view' || mode === 'delete') && sel ? 'view' : 'list');
          return { refresh: true };
        },
        mkdir: () => {
          setMode('mkdir');
          return { refresh: true };
        },
        filter: () => {
          setMode('filter');
          return { refresh: true };
        },
        'do-filter': (scope, event) => {
          filter = formText(event, 'data.name').slice(0, 80);
          setMode('list');
          return { refresh: true };
        },
        grep: () => {
          setMode('grep-form');
          return { refresh: true };
        },
        'do-grep': (scope, event) => {
          ensureRoot(scope);
          grepQuery = formText(event, 'data.name').slice(0, 80);
          grepHits = [];
          grepTruncated = false;
          if (grepQuery === '') return note('先输入要找的文字');
          const q = grepQuery.toLowerCase();
          const walk = (rel, depth) => {
            if (depth > MAX_SEND_DIR_DEPTH || grepTruncated) return;
            const rd = readDir(rel);
            if (rd.error) return;
            for (const e of sortEntries(rd.entries)) {
              if (grepHits.length >= MAX_GREP_HITS) { grepTruncated = true; return }
              if (e.isDir) { walk(e.rel, depth + 1); continue }
              if (e.size > MAX_GREP_FILE) continue;
              try {
                const lines = fs.readFileSync(inside(e.rel), 'utf8').split(/\r?\n/);
                for (let i = 0; i < lines.length; i++) {
                  if (grepHits.length >= MAX_GREP_HITS) { grepTruncated = true; return }
                  if (lines[i].toLowerCase().includes(q)) {
                    grepHits.push({ rel: e.rel, line: i + 1, text: lines[i].trim() });
                  }
                }
              } catch {}
            }
          };
          walk(dir, 0);
          setMode('grep');
          return { refresh: true };
        },
        'grep-open': (scope, event) => {
          ensureRoot(scope);
          const rel = String(argOf(event, 'rel') || '');
          const st = statOf(rel);
          if (!st) return { toast: '这个条目已经不在了' };
          if (st.isDirectory()) { dir = rel; sel = ''; picked = []; filter = ''; setMode('list'); return { refresh: true } }
          sel = rel;
          setMode('view');
          return { refresh: true };
        },
        'grep-back': () => {
          setMode('list');
          return { refresh: true };
        },
        edit: (scope) => {
          ensureRoot(scope);
          const abs = inside(sel);
          if (!abs) return { toast: '先选一个文件' };
          const st = statOf(sel);
          if (!st || st.isDirectory()) return { toast: '只能编辑文件' };
          if (st.size > MAX_EDIT_CHARS) return { toast: '文件太大，改不了（最多 ' + MAX_EDIT_CHARS + ' 字符）' };
          try {
            editBody = fs.readFileSync(abs, 'utf8');
          } catch {
            return { toast: '这个文件读不出文字' };
          }
          if (editBody.length > MAX_EDIT_CHARS) return { toast: '文件太长，改不了' };
          setMode('edit');
          return { refresh: true };
        },
        'do-edit': (scope, event) => {
          ensureRoot(scope);
          const abs = inside(sel);
          if (!abs) return { toast: '文件已经不在了' };
          const body = formText(event, 'data.body');
          if (body.length > MAX_EDIT_CHARS) return note('内容太长，没保存');
          try {
            fs.writeFileSync(abs, body, 'utf8');
          } catch {
            return note('保存失败，看看权限');
          }
          editBody = '';
          setMode('view');
          return note('已保存');
        },
        'clear-filter': () => {
          filter = '';
          setMode('list');
          return { refresh: true };
        },
        'do-mkdir': (scope, event) => {
          ensureRoot(scope);
          const name = formText(event);
          if (name === '') return note('名字不能空着');
          if (name.indexOf('/') >= 0) return note('名字里不能有斜杠');
          const abs = inside(dir === '' ? name : dir + '/' + name);
          if (!abs) return note('这个位置不能建');
          if (fs.existsSync(abs)) return note('已经有同名的了');
          try {
            fs.mkdirSync(abs, { recursive: true });
          } catch {
            return note('建文件夹失败，看看权限');
          }
          setMode('list');
          return note('已建好 ' + name);
        },
        'rename-pick': () => {
          picked = [];
          sel = '';
          setMode('rename-pick');
          return { refresh: true };
        },
        'cancel-rename-pick': () => {
          setMode('list');
          return { refresh: true };
        },
        'pick-rename': (scope, event) => {
          ensureRoot(scope);
          const rel = String(argOf(event, 'rel') || '');
          if (!rel) return { toast: '没认出这个条目' };
          if (!statOf(rel)) return { toast: '这个条目已经不在了' };
          sel = rel;
          setMode('rename');
          return { refresh: true };
        },
        rename: () => {
          if (!sel) return { toast: '先选一个条目' };
          setMode('rename');
          return { refresh: true };
        },
        'do-rename': (scope, event) => {
          ensureRoot(scope);
          const name = formText(event);
          if (name === '') return note('名字不能空着');
          if (name.indexOf('/') >= 0) return note('名字里不能有斜杠');
          const from = inside(sel);
          const to = inside(dir === '' ? name : dir + '/' + name);
          if (!from || !to) return note('这个位置不能改');
          if (from === to) {
            setMode('view');
            return { refresh: true };
          }
          if (fs.existsSync(to)) return note('已经有同名的了');
          try {
            fs.renameSync(from, to);
          } catch {
            return note('改名失败，看看权限');
          }
          sel = relOf(to);
          setMode(mode === 'select' ? 'select' : 'view');
          return note('已改名为 ' + name);
        },
        delete: () => {
          if (picked.length === 0) return { toast: '先选一个条目' };
          if (picked.length > 1) {
            confirmAll = true;
            setMode('remove-all');
            return { refresh: true };
          }
          confirmAll = false;
          mode = 'delete';
          return { refresh: true };
        },
        'confirm-delete-all': (scope, event) => {
          ensureRoot(scope);
          const confirmed = argOf(event, 'confirmed');
          const rels = picked.slice();
          confirmAll = false;
          if (confirmed === false) {
            setMode('select');
            return { refresh: true };
          }
          let ok = 0;
          let bad = 0;
          for (const rel of rels) {
            const abs = inside(rel);
            if (!abs) { bad++; continue; }
            try {
              fs.rmSync(abs, { recursive: true, force: true });
              ok++;
            } catch {
              bad++;
            }
          }
          picked = [];
          sel = '';
          setMode('list');
          if (ok === 0) return note('删除失败，看看权限');
          return note(bad > 0 ? '已删除 ' + ok + ' 项，' + bad + ' 项没删掉' : '已删除 ' + ok + ' 项');
        },
        'confirm-delete': (scope, event) => {
          ensureRoot(scope);
          const confirmed = argOf(event, 'confirmed');
          if (confirmed === false) {
            setMode('view');
            return { refresh: true };
          }
          const abs = inside(sel);
          if (!abs) return { toast: '这个位置不能删' };
          try {
            fs.rmSync(abs, { recursive: true, force: true });
          } catch {
            return { toast: '删除失败，看看权限' };
          }
          sel = '';
          setMode('list');
          return note('已删除');
        },
        download: (scope) => {
          ensureRoot(scope);
          const abs = inside(sel);
          if (!abs) return { toast: '这个位置读不了' };
          try {
            const target = exportDir();
            if (!target) return { toast: '找不到下载目录' };
            const base = path.join(target, safeName(path.basename(abs)));
            let dest = base;
            const ext = path.extname(base);
            const stem = base.slice(0, base.length - ext.length);
            let i = 1;
            while (fs.existsSync(dest)) dest = stem + '-' + i++ + ext;
            fs.cpSync(abs, dest, { recursive: true });
            return { copy: dest, toast: '已存到下载/DSH-Go' };
          } catch {
            return { toast: '复制失败，看看权限' };
          }
        },
        'send-files': (scope, event) => {
          ensureRoot(scope);
          const locale = (event && event.locale) || '';
          const rels = mode === 'select' ? picked.slice() : (sel ? [sel] : []);
          if (rels.length === 0) return { toast: tr(locale, '先选一个文件', 'Pick a file first') };
          if (!scope || typeof scope.sessionId !== 'string' || scope.sessionId === '') {
            return { toast: tr(locale, '先打开一个对话再发', 'Open a chat first') };
          }
          if (rels.length > MAX_SEND_FILES) {
            return { toast: tr(locale, '一次最多发 ' + MAX_SEND_FILES + ' 个', 'Send up to ' + MAX_SEND_FILES) };
          }
          const prepared = prepareSend(rels);
          if (prepared.error === 'gone') return { toast: tr(locale, '这个文件已经不在了', 'That file is gone') };
          if (prepared.error) return { toast: tr(locale, '这个文件读不了', 'Cannot read that file') };
          return {
            pending: { label: tr(locale, '正在发给模型', 'Sending'), timeoutMs: 60000 },
            result: async (signal) => {
              try {
                const sent = await sendFiles(scope, prepared, locale, signal);
                const part = sent.retried ? tr(locale, '（图片未附带）', ' (without images)') : '';
                const tail = prepared.truncated > 0 ? tr(locale, '，部分未展开', ', some not expanded') : '';
                const done = tr(locale, '已发给模型', 'Sent to the model') + part + tail;
                return { toast: done };
              } catch (error) {
                return { toast: sendErrorText(error, locale, signal) };
              }
            }
          };
        },
        pick: () => ({ type: 'pickFile', action: 'selected', maxFiles: 1 }),
        selected: async (scope, event) => {
          ensureRoot(scope);
          const value = (event && event.value) || {};
          if (value.status === 'cancelled') return { toast: '没有选文件' };
          if (value.status !== 'selected' || !Array.isArray(value.files) || value.files.length === 0) return { toast: '没有选文件' };
          const file = value.files[0];
          if (Number(file.bytes) > MAX_PICK_BYTES) return { toast: '这次最多传 8 MB' };
          let buf = null;
          try {
            const raw = await dshGo.readPickedFile(file.handle);
            const bytes = raw && raw.bytes ? raw.bytes : raw;
            buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
          } catch {
            return { toast: '文件读不出来' };
          }
          if (!buf || buf.length === 0) return { toast: '文件是空的' };
          const name = safeName(file.name);
          const abs = inside(dir === '' ? name : dir + '/' + name);
          if (!abs) return { toast: '这个位置不能放' };
          try {
            let dest = abs;
            const ext = path.extname(abs);
            const stem = abs.slice(0, abs.length - ext.length);
            let i = 1;
            while (fs.existsSync(dest)) dest = stem + '-' + i++ + ext;
            fs.writeFileSync(dest, buf);
          } catch {
            return { toast: '存不进这个目录' };
          }
          setMode('list');
          return note('已上传 ' + name);
        }
      }
    });
  });
}
