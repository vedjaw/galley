import { BookOpen, ChevronDown, ChevronRight, File, FilePlus, FileText, Folder, Image, Pencil, Star, Trash2, Upload } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import type { DragEvent } from 'react';
import type { FileMeta } from '../api.ts';

interface FolderNode {
  name: string;
  path: string;
  folders: Map<string, FolderNode>;
  files: FileMeta[];
}

interface Props {
  files: FileMeta[];
  activeId: string | null;
  mainFile: string;
  pendingPaths: Set<string>;
  canEdit: boolean;
  onOpen: (file: FileMeta) => void;
  onCreate: (folder: string) => void;
  onUpload: (files: File[], folder: string) => void;
  onRename: (file: FileMeta) => void;
  onDelete: (file: FileMeta) => void;
  onSetMain: (file: FileMeta) => void;
}

function buildTree(files: FileMeta[]): FolderNode {
  const root: FolderNode = { name: '', path: '', folders: new Map(), files: [] };
  for (const file of files) {
    let node = root;
    for (const part of file.path.split('/').slice(0, -1)) {
      if (!node.folders.has(part)) node.folders.set(part, { name: part, path: node.path ? `${node.path}/${part}` : part, folders: new Map(), files: [] });
      node = node.folders.get(part)!;
    }
    node.files.push(file);
  }
  return root;
}

function FileIcon({ path }: { path: string }) {
  if (/\.(tex|ltx|sty|cls)$/i.test(path)) return <FileText size={15} className="tree-icon" />;
  if (/\.bib$/i.test(path)) return <BookOpen size={15} className="tree-icon" />;
  if (/\.(png|jpe?g|gif|webp|svg|pdf|eps)$/i.test(path)) return <Image size={15} className="tree-icon" />;
  return <File size={15} className="tree-icon" />;
}

export function FileTree(props: Props) {
  const tree = useMemo(() => buildTree(props.files), [props.files]);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [dropping, setDropping] = useState(false);
  const uploadInput = useRef<HTMLInputElement>(null);
  const activePath = props.files.find((file) => file.id === props.activeId)?.path ?? '';
  const currentFolder = activePath.includes('/') ? activePath.slice(0, activePath.lastIndexOf('/')) : '';

  const toggle = (path: string) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });

  function onDrop(event: DragEvent) {
    event.preventDefault();
    setDropping(false);
    if (props.canEdit && event.dataTransfer.files.length) props.onUpload([...event.dataTransfer.files], currentFolder);
  }

  function renderFolder(node: FolderNode, depth: number) {
    const folders = [...node.folders.values()].sort((a, b) => a.name.localeCompare(b.name));
    const files = [...node.files].sort((a, b) => a.path.localeCompare(b.path));
    return (
      <>
        {folders.map((folder) => (
          <div key={`d:${folder.path}`}>
            <div className="tree-row" style={{ paddingLeft: 6 + depth * 14 }} onClick={() => toggle(folder.path)}>
              {collapsed.has(folder.path) ? <ChevronRight size={14} className="tree-icon" /> : <ChevronDown size={14} className="tree-icon" />}
              <Folder size={15} className="tree-icon" />
              <span className="label">{folder.name}</span>
              {props.canEdit && (
                <span className="row-actions">
                  <button
                    className="icon-btn"
                    title={`New file in ${folder.path}`}
                    aria-label={`New file in ${folder.path}`}
                    onClick={(event) => (event.stopPropagation(), props.onCreate(folder.path))}
                  >
                    <FilePlus size={13} />
                  </button>
                </span>
              )}
            </div>
            {!collapsed.has(folder.path) && renderFolder(folder, depth + 1)}
          </div>
        ))}
        {files.map((file) => {
          const name = file.path.slice(file.path.lastIndexOf('/') + 1);
          const isMain = file.path === props.mainFile;
          return (
            <div
              key={file.id}
              className={`tree-row${file.id === props.activeId ? ' active' : ''}`}
              style={{ paddingLeft: 26 + depth * 14 }}
              onClick={() => props.onOpen(file)}
              title={file.path}
            >
              <FileIcon path={file.path} />
              <span className="label">{name}</span>
              {props.pendingPaths.has(file.path) && <span className="pending-dot" title="Has a suggested change from Claude" />}
              {isMain && <Star size={12} fill="currentColor" className="tree-icon" aria-label="Main file" />}
              {props.canEdit && (
                <span className="row-actions" onClick={(event) => event.stopPropagation()}>
                  {!isMain && /\.tex$/i.test(file.path) && (
                    <button className="icon-btn" title="Set as main file" aria-label="Set as main file" onClick={() => props.onSetMain(file)}>
                      <Star size={13} />
                    </button>
                  )}
                  <button className="icon-btn" title="Rename or move" aria-label="Rename" onClick={() => props.onRename(file)}>
                    <Pencil size={13} />
                  </button>
                  <button className="icon-btn" title="Delete" aria-label="Delete" onClick={() => props.onDelete(file)}>
                    <Trash2 size={13} />
                  </button>
                </span>
              )}
            </div>
          );
        })}
      </>
    );
  }

  return (
    <aside className="sidebar">
      <div className="sidebar-head">
        <span className="spacer">Files</span>
        {props.canEdit && (
          <>
            <button className="icon-btn" title="New file" aria-label="New file" onClick={() => props.onCreate(currentFolder)}>
              <FilePlus size={15} />
            </button>
            <button className="icon-btn" title="Upload files" aria-label="Upload files" onClick={() => uploadInput.current?.click()}>
              <Upload size={15} />
            </button>
            <input
              ref={uploadInput}
              type="file"
              multiple
              hidden
              onChange={(event) => {
                if (event.target.files?.length) props.onUpload([...event.target.files], currentFolder);
                event.target.value = '';
              }}
            />
          </>
        )}
      </div>
      <div
        className={`file-tree${dropping ? ' drop-target' : ''}`}
        onDragOver={(event) => {
          if (!props.canEdit) return;
          event.preventDefault();
          setDropping(true);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false);
        }}
        onDrop={onDrop}
      >
        {renderFolder(tree, 0)}
      </div>
      {props.canEdit && <div className="sidebar-foot">Drop files here to upload.</div>}
    </aside>
  );
}
