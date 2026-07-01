import { useState, useRef, useEffect, useCallback } from 'react';
import {
  uploadPDFWithDedup, uploadImages, uploadBatch,
  getStatus, thumbnailUrl, retryJob, listPDFs, getValidation, processFolder,
} from '../api/client';
import type { StatusResponse } from '../api/client';

interface Props {
  onDone: (jobIds: string[]) => void;
}

const POLL_INTERVAL = 3000;
const MAX_POLL_TIME = 600_000;

type UploadMode = 'pdf' | 'images' | 'zip' | 'batch' | 'folder';
type Phase = 'idle' | 'uploading' | 'processing' | 'error' | 'done';

interface StageDef {
  key: string;
  label: string;
  icon: string;
}
const STAGES: StageDef[] = [
  { key: 'queued',                 label: 'Uploaded',              icon: '📋' },
  { key: 'preprocessing',          label: 'Preprocessing',         icon: '🖼️' },
  { key: 'primary_extraction',     label: 'Primary Extraction',    icon: '🤖' },
  { key: 'field_mapping',          label: 'Field Mapping',         icon: '🗺️' },
  { key: 'secondary_verification', label: 'Verification',          icon: '✅' },
  { key: 'done',                   label: 'Complete',              icon: '🎉' },
];

const STATUS_ICON: Record<string, { emoji: string; label: string }> = {
  queued:                 { emoji: '📋', label: 'Queued' },
  preprocessing:          { emoji: '🖼️', label: 'Preprocessing pages' },
  primary_extraction:     { emoji: '🤖', label: 'Running primary AI extraction' },
  field_mapping:          { emoji: '🗺️', label: 'Mapping fields to bounding boxes' },
  secondary_verification: { emoji: '✅', label: 'Running verification' },
  done:                   { emoji: '🎉', label: 'Complete' },
  error:                  { emoji: '❌', label: 'Error' },
  incomplete:             { emoji: '⚠️', label: 'Incomplete' },
};

function ts(): string {
  return new Date().toLocaleTimeString('en-US', { hour12: false });
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

interface PdfEntry {
  id?: number;
  filename: string;
  job_id?: string;
  status?: string;
  uploaded_at?: string;
  file_hash?: string;
  file_size?: number;
  overall_confidence?: number;
  input_type?: string;
}

function PdfSidebar({ pdfs, onSelect, onRefresh }: {
  pdfs: PdfEntry[];
  onSelect: (jobId: string) => void;
  onRefresh: () => void;
}) {
  return (
    <div style={{
      width: 260, borderRight: '1px solid var(--color-border)', background: 'var(--color-surface)',
      display: 'flex', flexDirection: 'column', overflow: 'hidden',
      flexShrink: 0,
    }}>
      <div style={{
        padding: '12px 14px', borderBottom: '1px solid var(--color-border)',
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
      }}>
        <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--color-text)' }}>
          Documents
        </span>
        <button onClick={onRefresh} style={{
          border: 'none', background: 'none', cursor: 'pointer',
          fontSize: 16, color: 'var(--color-text-secondary)', padding: 2,
          borderRadius: 'var(--radius-sm)',
          transition: 'color var(--transition-fast)',
        }} title="Refresh">↻</button>
      </div>
      <div style={{ flex: 1, overflow: 'auto', padding: 4 }}>
        {pdfs.length === 0 ? (
          <div style={{ padding: 16, textAlign: 'center', fontSize: 12, color: 'var(--color-text-muted)' }}>
            No documents uploaded yet
          </div>
        ) : pdfs.map((p, i) => {
          const statusColor = p.status === 'done' ? 'var(--color-success)'
            : p.status === 'error' ? 'var(--color-danger)'
            : p.status === 'incomplete' ? 'var(--color-warning)'
            : 'var(--color-warning)';
          const typeIcon = p.input_type === 'image_set' ? '🖼️' : '📄';
          return (
            <div
              key={p.job_id || i}
              onClick={() => p.job_id && onSelect(p.job_id)}
              style={{
                padding: '8px 10px', borderRadius: 'var(--radius-md)', cursor: 'pointer',
                borderBottom: '1px solid var(--color-border-light)',
                transition: 'background var(--transition-fast)',
              }}
              onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--color-bg)'; }}
              onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; }}
            >
              <div style={{ fontSize: 12, fontWeight: 500, color: 'var(--color-text)', display: 'flex', alignItems: 'center', gap: 6 }}>
                <span>{typeIcon}</span>
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
                  {p.filename === 'input.pdf' ? (p.job_id || 'Unknown') : p.filename}
                </span>
              </div>
              <div style={{ display: 'flex', gap: 6, marginTop: 2, fontSize: 10, color: 'var(--color-text-muted)' }}>
                {p.status && (
                  <span style={{ color: statusColor, fontWeight: 600 }}>{p.status}</span>
                )}
                {p.overall_confidence != null && (
                  <span>{p.overall_confidence}%</span>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export default function UploadPage({ onDone }: Props) {
  const [mode, setMode] = useState<UploadMode>('pdf');
  const [files, setFiles] = useState<File[]>([]);
  const [phase, setPhase] = useState<Phase>('idle');
  const [statusMsg, setStatusMsg] = useState('');
  const [logs, setLogs] = useState<Array<{ t: string; msg: string }>>([]);
  const [numPages, setNumPages] = useState(0);
  const [jobId, setJobId] = useState<string | null>(null);
  const [currentStatus, setCurrentStatus] = useState('');
  const [progress, setProgress] = useState(0);
  const [pdfs, setPdfs] = useState<PdfEntry[]>([]);
  const [showDedupDialog, setShowDedupDialog] = useState(false);
  const [dedupInfo, setDedupInfo] = useState<any>(null);
  const [uploadQueue, setUploadQueue] = useState<File[]>([]);
  const [isUploadingBatch, setIsUploadingBatch] = useState(false);
  const [batchResults, setBatchResults] = useState<any[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const startRef = useRef<number>(0);
  const logEndRef = useRef<HTMLDivElement>(null);
  const fileDropRef = useRef<HTMLDivElement>(null);

  const loadPdfs = useCallback(async () => {
    try {
      const data = await listPDFs();
      setPdfs(Array.isArray(data) ? data : []);
    } catch {}
  }, []);

  useEffect(() => {
    loadPdfs();
  }, [loadPdfs]);

  const stopPoll = useCallback(() => {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = undefined;
    }
  }, []);

  useEffect(() => {
    return () => stopPoll();
  }, [stopPoll]);

  useEffect(() => {
    logEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [logs]);

  const addLog = useCallback((msg: string) => {
    setLogs((prev) => [...prev, { t: ts(), msg }]);
  }, []);

  const syncLogs = useCallback((backendLog: Array<{ t: string; msg: string }>) => {
    if (!backendLog || backendLog.length === 0) return;
    setLogs((prev) => {
      const existing = new Set(prev.map((e) => `${e.t}|${e.msg}`));
      const newEntries = backendLog.filter((e) => !existing.has(`${e.t}|${e.msg}`));
      if (newEntries.length === 0) return prev;
      return [...prev, ...newEntries];
    });
  }, []);

  const poll = useCallback(async (id: string) => {
    try {
      const s: StatusResponse = await getStatus(id);
      setCurrentStatus(s.status);
      if (s.message) setStatusMsg(s.message);
      if (s.pages && s.pages > 0) setNumPages(s.pages);
      if (s.log) syncLogs(s.log);

      const stageOrder = STAGES.map((st) => st.key);
      const idx = stageOrder.indexOf(s.status);
      if (idx >= 0) setProgress(Math.round((idx / (stageOrder.length - 1)) * 100));

      if (Date.now() - startRef.current > MAX_POLL_TIME) {
        stopPoll();
        setPhase('error');
        addLog('❌ TIMEOUT: Pipeline took too long.');
        return;
      }

      if (s.status === 'done') {
        setProgress(100);
        addLog('✅ Pipeline complete!');
        stopPoll();
        setTimeout(() => {
          onDone([id]);
          loadPdfs();
        }, 800);
      } else if (s.status === 'error') {
        stopPoll();
        setPhase('error');
        addLog(`❌ ${s.message || 'Unknown error'}`);
      } else if (s.status === 'incomplete') {
        stopPoll();
        setPhase('error');
        addLog(`⚠️ ${s.message || 'Document incomplete'}`);
        addLog(`📋 Check validation report for details.`);
      }
    } catch {
      addLog('⚠️ Connection issue — retrying...');
    }
  }, [onDone, stopPoll, addLog, syncLogs, loadPdfs]);

  const processQueue = useCallback(async () => {
    if (uploadQueue.length === 0) {
      setIsUploadingBatch(false);
      return;
    }
    setIsUploadingBatch(true);
    const file = uploadQueue[0];
    addLog(`Uploading ${file.name}...`);

    try {
      const resp = await uploadPDFWithDedup(file);
      if (resp.duplicate) {
        setDedupInfo(resp);
        setShowDedupDialog(true);
        setUploadQueue((prev) => prev.slice(1));
        return;
      }
      const id = resp.job_id;
      setJobId(id);
      setPhase('processing');
      addLog(`✅ Uploaded. Job ID: ${id}`);
      addLog('🚀 Starting extraction pipeline...');
      startRef.current = Date.now();
      stopPoll();
      pollRef.current = setInterval(() => poll(id), POLL_INTERVAL);
      setUploadQueue((prev) => prev.slice(1));
    } catch (e: any) {
      setPhase('error');
      addLog(`❌ Upload failed: ${e.message}`);
      setUploadQueue([]);
      setIsUploadingBatch(false);
    }
  }, [uploadQueue, addLog, stopPoll, poll]);

  useEffect(() => {
    if (uploadQueue.length > 0 && !isUploadingBatch && !showDedupDialog) {
      processQueue();
    }
  }, [uploadQueue, isUploadingBatch, showDedupDialog, processQueue]);

  const startUpload = useCallback((fileList: FileList | File[]) => {
    if (mode === 'pdf') {
      const pdfFiles = Array.from(fileList).filter(
        (f) => f.name.endsWith('.pdf') || f.type === 'application/pdf'
      );
      if (pdfFiles.length === 0) {
        addLog('⚠️ No PDF files found in selection.');
        return;
      }
      if (pdfFiles.length === 1) {
        setFiles(pdfFiles);
        setLogs([]);
        setPhase('uploading');
        setUploadQueue(pdfFiles);
      } else {
        setLogs([]);
        uploadBatchAll(pdfFiles);
      }
    } else if (mode === 'images') {
      const imgs = Array.from(fileList).filter(
        (f) => /\.(jpg|jpeg|png|tiff?)$/i.test(f.name)
      );
      if (imgs.length === 0) {
        addLog('⚠️ No image files found.');
        return;
      }
      setFiles(imgs);
      setLogs([]);
      setPhase('uploading');
      setBatchResults([]);
      uploadImageSet(imgs);
    } else if (mode === 'batch' || mode === 'folder') {
      const all = Array.from(fileList);
      if (all.length === 0) return;
      setFiles(all);
      setLogs([]);
      setPhase('uploading');
      setBatchResults([]);
      uploadBatchAll(all);
    }
  }, [mode, addLog]);

  const uploadBatchAll = useCallback(async (allFiles: File[]) => {
    addLog(`Uploading ${allFiles.length} files as batch...`);
    setPhase('uploading');
    try {
      const resp = await uploadBatch(allFiles);
      setBatchResults(resp.results || []);
      addLog(`✅ Batch submitted: ${resp.total} items`);
      const jobIds: string[] = [];
      for (const r of resp.results || []) {
        const icon = r.type === 'pdf' ? '📄' : r.type === 'image_set' ? '🖼️' : '📦';
        addLog(`  ${icon} ${r.filename || r.name} → ${r.job_id}`);
        if (r.job_id) jobIds.push(r.job_id);
      }
      if (jobIds.length > 0) {
        setTimeout(() => {
          onDone(jobIds);
          loadPdfs();
        }, 500);
      }
    } catch (e: any) {
      setPhase('error');
      addLog(`❌ Batch upload failed: ${e.message}`);
    }
  }, [addLog, onDone, loadPdfs]);

  const uploadImageSet = useCallback(async (imageFiles: File[]) => {
    addLog(`Uploading ${imageFiles.length} images for page classification...`);
    setPhase('uploading');
    try {
      const resp = await uploadImages(imageFiles);
      const id = resp.job_id;
      setJobId(id);
      setPhase('processing');
      addLog(`✅ ${imageFiles.length} images uploaded. Job ID: ${id}`);
      addLog('🔍 Classifying pages by content (ignoring filenames)...');
      startRef.current = Date.now();
      stopPoll();
      pollRef.current = setInterval(() => poll(id), POLL_INTERVAL);
    } catch (e: any) {
      setPhase('error');
      addLog(`❌ Upload failed: ${e.message}`);
    }
  }, [addLog, stopPoll, poll]);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    if (e.dataTransfer.files.length > 0) {
      if (mode === 'pdf') {
        const hasPdf = Array.from(e.dataTransfer.files).some(
          f => f.name.endsWith('.pdf') || f.type === 'application/pdf'
        );
        if (!hasPdf && !Array.from(e.dataTransfer.files).some(
          f => /\.(jpg|jpeg|png|tiff?)$/i.test(f.name)
        )) {
          addLog('⚠️ No supported files found.');
          return;
        }
        startUpload(e.dataTransfer.files);
      } else {
        startUpload(e.dataTransfer.files);
      }
    }
  }, [mode, startUpload, addLog]);

  const handleFileSelect = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      startUpload(e.target.files);
    }
  }, [startUpload]);

  const handleFolderSelect = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      const allFiles = Array.from(e.target.files);
      if (allFiles.length === 0) return;
      setLogs([]);
      setPhase('uploading');
      setBatchResults([]);
      uploadBatchAll(allFiles);
    }
  }, [uploadBatchAll]);

  const handleDedupContinue = useCallback(() => {
    const file = uploadQueue[0];
    if (!file) return;
    setShowDedupDialog(false);
    addLog(`⏭️ Skipping duplicate: ${file.name}`);
    setUploadQueue((prev) => prev.slice(1));
  }, [uploadQueue, addLog]);

  const handleDedupView = useCallback(() => {
    setShowDedupDialog(false);
    setUploadQueue([]);
    if (dedupInfo?.existing_job_id) {
      onDone([dedupInfo.existing_job_id]);
    } else if (dedupInfo?.pdf?.id) {
      addLog('ℹ️ Already uploaded. Select from sidebar.');
    }
  }, [dedupInfo, onDone, addLog]);

  const handleSidebarSelect = useCallback((jid: string) => {
    onDone([jid]);
  }, [onDone]);

  const handleModeSwitch = useCallback((newMode: UploadMode) => {
    setMode(newMode);
    setFiles([]);
    setLogs([]);
    setPhase('idle');
    setBatchResults([]);
  }, []);

  const currentStage = currentStatus || (phase === 'uploading' ? 'queued' : '');
  const stageIndex = STAGES.findIndex((s) => s.key === currentStage);
  const showPreview = phase === 'processing' && numPages > 0;
  const isProcessing = phase === 'processing' || phase === 'uploading';

  const getAcceptAttr = () => {
    if (mode === 'pdf') return '.pdf';
    if (mode === 'images') return '.jpg,.jpeg,.png,.tiff,.tif';
    if (mode === 'zip') return '.zip';
    return '.pdf,.jpg,.jpeg,.png,.tiff,.tif,.zip';
  };

  const MODE_LABELS: Record<UploadMode, { icon: string; label: string; desc: string }> = {
    pdf: { icon: '📄', label: 'PDF', desc: 'Single or batch PDF upload' },
    images: { icon: '🖼️', label: 'Images', desc: 'Upload 6 page images (auto-ordered)' },
    zip: { icon: '📦', label: 'ZIP', desc: 'ZIP file with page images' },
    batch: { icon: '📋', label: 'Mixed', desc: 'Mix of PDFs + images + ZIPs' },
    folder: { icon: '📁', label: 'Folder', desc: 'Process entire folder (concurrent batch)' },
  };

  return (
    <div style={{
      flex: 1, display: 'flex',
      background: 'var(--color-bg)',
      fontFamily: 'var(--font-sans)', overflow: 'hidden',
    }}>
      <PdfSidebar pdfs={pdfs} onSelect={handleSidebarSelect} onRefresh={loadPdfs} />

      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        <div style={{
          padding: '12px 24px', borderBottom: '1px solid var(--color-border)',
          background: 'rgba(255,255,255,0.85)', backdropFilter: 'blur(12px)',
          display: 'flex', alignItems: 'center', gap: 12,
          position: 'relative',
          zIndex: 5,
        }}>
          <div style={{
            width: 32, height: 32, borderRadius: 8,
            background: 'var(--color-primary-gradient)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            color: '#fff', fontSize: 16, fontWeight: 700,
            boxShadow: 'var(--shadow-primary)',
          }}>O</div>
          <h1 style={{ fontSize: 20, fontWeight: 700, color: 'var(--color-text)', margin: 0, letterSpacing: '-0.02em' }}>
            OCR Extraction
          </h1>
          {phase === 'processing' && jobId && (
            <span style={{
              fontSize: 11, color: 'var(--color-text-muted)', fontFamily: 'var(--font-mono)',
              marginLeft: 'auto', background: 'var(--color-surface-active)', padding: '2px 8px',
              borderRadius: 'var(--radius-sm)',
            }}>
              {jobId}
            </span>
          )}
        </div>

        <div style={{ flex: 1, overflow: 'auto', padding: 24 }}>
          {phase === 'idle' && files.length === 0 && (
            <div style={{
              display: 'flex', flexDirection: 'column',
              alignItems: 'center', justifyContent: 'center',
              paddingTop: 40, gap: 16,
            }}>
              <div style={{
                display: 'flex', gap: 4, marginBottom: 8,
                background: 'var(--color-border)', borderRadius: 10, padding: 3,
              }}>
                {(Object.entries(MODE_LABELS) as [UploadMode, typeof MODE_LABELS['pdf']][]).map(([key, val]) => (
                  <button
                    key={key}
                    onClick={() => handleModeSwitch(key)}
                    style={{
                      padding: '6px 14px', fontSize: 12, fontWeight: 600,
                      border: 'none', borderRadius: 7, cursor: 'pointer',
                      background: mode === key ? 'var(--color-surface)' : 'transparent',
                      color: mode === key ? 'var(--color-text)' : 'var(--color-text-secondary)',
                      boxShadow: mode === key ? 'var(--shadow-sm)' : 'none',
                      transition: 'all var(--transition-fast)',
                    }}
                    title={val.desc}
                  >
                    {val.icon} {val.label}
                  </button>
                ))}
              </div>

              <div
                ref={fileDropRef}
                onDragOver={(e) => e.preventDefault()}
                onDrop={handleDrop}
                onClick={() => inputRef.current?.click()}
                style={{
                  width: 520, maxWidth: '90vw', height: 220,
                  border: '2px dashed var(--color-text-muted)',
                  borderRadius: 'var(--radius-2xl)',
                  display: 'flex', flexDirection: 'column',
                  alignItems: 'center', justifyContent: 'center',
                  cursor: 'pointer', background: 'var(--color-surface)', gap: 10,
                  transition: 'border-color var(--transition-normal), box-shadow var(--transition-normal), background var(--transition-normal)',
                  boxShadow: 'var(--shadow-sm)',
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.borderColor = 'var(--color-primary)';
                  e.currentTarget.style.boxShadow = '0 4px 16px rgba(37,99,235,0.12)';
                  e.currentTarget.style.background = '#fafcff';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.borderColor = 'var(--color-text-muted)';
                  e.currentTarget.style.boxShadow = 'var(--shadow-sm)';
                  e.currentTarget.style.background = 'var(--color-surface)';
                }}
              >
                <div style={{
                  fontSize: 44, opacity: 0.5, marginBottom: 4,
                  filter: 'grayscale(0.3)',
                }}>
                  {MODE_LABELS[mode].icon}
                </div>
                <div style={{ fontSize: 15, color: 'var(--color-text-tertiary)', fontWeight: 500, textAlign: 'center', maxWidth: 360 }}>
                  {mode === 'pdf' && 'Drop PDFs here or click to browse'}
                  {mode === 'images' && 'Drop 6 page images here (auto-ordered by content)'}
                  {mode === 'zip' && 'Drop a ZIP file containing page images'}
                  {mode === 'batch' && 'Drop PDFs, images, or ZIP files (auto-detected)'}
                  {mode === 'folder' && 'Select a folder containing PDFs and image subfolders'}
                </div>
                <div style={{ fontSize: 11, color: 'var(--color-text-muted)' }}>
                  {MODE_LABELS[mode].desc}
                </div>
              </div>

              <input
                ref={inputRef}
                type="file"
                accept={getAcceptAttr()}
                multiple
                hidden
                onChange={handleFileSelect}
              />
              <input
                ref={folderInputRef}
                type="file"
                // @ts-ignore
                webkitdirectory=""
                directory=""
                multiple
                hidden
                onChange={handleFolderSelect}
              />
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <button onClick={() => inputRef.current?.click()} style={{
                  padding: '8px 18px', fontSize: 13, fontWeight: 600,
                  border: '1px solid var(--color-border-hover)', borderRadius: 'var(--radius-lg)',
                  background: 'var(--color-surface)', cursor: 'pointer',
                  color: 'var(--color-text-tertiary)',
                  transition: 'all var(--transition-fast)',
                }}
                  onMouseEnter={(e) => { e.currentTarget.style.borderColor = 'var(--color-primary)'; e.currentTarget.style.color = 'var(--color-primary)'; }}
                  onMouseLeave={(e) => { e.currentTarget.style.borderColor = 'var(--color-border-hover)'; e.currentTarget.style.color = 'var(--color-text-tertiary)'; }}
                >
                  {mode === 'zip' ? 'Select ZIP' : mode === 'images' ? 'Select Images' : 'Select Files'}
                </button>
                {mode !== 'images' && mode !== 'zip' && (
                  <>
                    <span style={{ fontSize: 11, color: 'var(--color-text-muted)' }}>or</span>
                    <button onClick={() => folderInputRef.current?.click()} style={{
                      padding: '8px 18px', fontSize: 13, fontWeight: 600,
                      border: '1px solid var(--color-border-hover)', borderRadius: 'var(--radius-lg)',
                      background: 'var(--color-surface)', cursor: 'pointer',
                      color: 'var(--color-text-tertiary)',
                      transition: 'all var(--transition-fast)',
                    }}
                      onMouseEnter={(e) => { e.currentTarget.style.borderColor = 'var(--color-primary)'; e.currentTarget.style.color = 'var(--color-primary)'; }}
                      onMouseLeave={(e) => { e.currentTarget.style.borderColor = 'var(--color-border-hover)'; e.currentTarget.style.color = 'var(--color-text-tertiary)'; }}
                    >
                      Select Folder
                    </button>
                  </>
                )}
              </div>
            </div>
          )}

          {phase === 'idle' && files.length > 0 && (
            <div style={{
              display: 'flex', flexDirection: 'column',
              alignItems: 'center', justifyContent: 'center',
              paddingTop: 40, gap: 20,
            }}>
              <div style={{
                textAlign: 'center',
                background: 'var(--color-surface)',
                border: '1px solid var(--color-border)',
                borderRadius: 'var(--radius-xl)',
                padding: '16px 32px',
                boxShadow: 'var(--shadow-md)',
              }}>
                <div style={{ fontSize: 18, fontWeight: 600, color: 'var(--color-text)' }}>
                  {files.length} file{files.length > 1 ? 's' : ''} selected
                </div>
                <div style={{ fontSize: 12, color: 'var(--color-text-muted)', marginTop: 4 }}>
                  {files.map(f => f.name).join(', ')}
                </div>
              </div>
              <div style={{ display: 'flex', gap: 12 }}>
                <button onClick={() => { setFiles([]); setUploadQueue([]); }}
                  style={{
                    padding: '10px 20px', fontSize: 14, fontWeight: 500,
                    border: '1px solid var(--color-border-hover)', borderRadius: 'var(--radius-lg)',
                    background: 'var(--color-surface)', cursor: 'pointer',
                    color: 'var(--color-text-tertiary)',
                    transition: 'all var(--transition-fast)',
                  }}
                  onMouseEnter={(e) => { e.currentTarget.style.borderColor = 'var(--color-text-muted)'; }}
                  onMouseLeave={(e) => { e.currentTarget.style.borderColor = 'var(--color-border-hover)'; }}
                >
                  Cancel
                </button>
                <button onClick={() => startUpload(files)}
                  style={{
                    padding: '10px 24px', fontSize: 14, fontWeight: 600,
                    border: 'none', borderRadius: 'var(--radius-lg)', cursor: 'pointer',
                    background: 'var(--color-primary-gradient)',
                    color: '#fff', boxShadow: 'var(--shadow-primary)',
                    transition: 'all var(--transition-fast)',
                  }}
                  onMouseEnter={(e) => { e.currentTarget.style.boxShadow = 'var(--shadow-primary-lg)'; e.currentTarget.style.filter = 'brightness(1.05)'; }}
                  onMouseLeave={(e) => { e.currentTarget.style.boxShadow = 'var(--shadow-primary)'; e.currentTarget.style.filter = 'none'; }}
                >
                  {mode === 'images' ? 'Upload & Classify' : mode === 'batch' ? 'Upload Mixed Batch' : 'Upload & Extract All'}
                </button>
              </div>
            </div>
          )}

          {(isProcessing || phase === 'error' || batchResults.length > 0) && (
            <div style={{ maxWidth: 780, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 20 }}>
              <div style={{
                background: 'var(--color-surface)', borderRadius: 'var(--radius-xl)',
                padding: '16px 20px', boxShadow: 'var(--shadow-md)',
                border: '1px solid var(--color-border)',
              }}>
                <h3 style={{ fontSize: 13, color: 'var(--color-text-secondary)', margin: '0 0 12px 0', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                  Pipeline Progress
                </h3>
                <div style={{ display: 'flex', gap: 4, marginBottom: 12 }}>
                  {STAGES.map((s, i) => {
                    const isPast = stageIndex > i;
                    const isCurrent = stageIndex === i;
                    const isError = phase === 'error' && isCurrent;
                      return (
                        <div key={s.key} style={{
                          flex: 1, display: 'flex', flexDirection: 'column',
                          alignItems: 'center', gap: 4, position: 'relative',
                        }}>
                          {i > 0 && (
                            <div style={{
                              position: 'absolute', top: 14, left: '-50%',
                              width: '100%', height: 2,
                              background: isPast ? 'var(--color-primary)' : 'var(--color-border)',
                              zIndex: 0,
                            }} />
                          )}
                          <div style={{
                            width: 28, height: 28, borderRadius: 14,
                            display: 'flex', alignItems: 'center', justifyContent: 'center',
                            fontSize: 12, fontWeight: 700, zIndex: 1,
                            background: isError ? 'var(--color-danger-light)' : isPast ? 'var(--color-primary)' : isCurrent ? 'var(--color-primary-light)' : 'var(--color-bg)',
                            border: `2px solid ${
                              isError ? 'var(--color-danger)' : isPast ? 'var(--color-primary)' : isCurrent ? 'var(--color-primary)' : 'var(--color-border)'
                            }`,
                            color: isPast ? '#fff' : isCurrent ? 'var(--color-primary)' : 'var(--color-text-muted)',
                            transition: 'all var(--transition-normal)',
                          }}>
                            {isPast ? '✓' : isError ? '✗' : s.icon}
                          </div>
                          <span style={{
                            fontSize: 10, color: isCurrent ? 'var(--color-primary)' : 'var(--color-text-muted)',
                            fontWeight: isCurrent ? 600 : 400, textAlign: 'center',
                            whiteSpace: 'nowrap',
                          }}>
                            {s.label}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                  <div style={{ width: '100%', height: 4, background: 'var(--color-border)', borderRadius: 2, overflow: 'hidden' }}>
                    <div style={{
                      width: `${progress}%`, height: '100%',
                      background: 'linear-gradient(90deg, var(--color-primary), var(--color-primary-border))',
                      borderRadius: 2, transition: 'width 0.5s ease',
                    }} />
                  </div>
                </div>

              {showPreview && (
                <div style={{
                  background: 'var(--color-surface)', borderRadius: 'var(--radius-xl)', padding: '12px 16px',
                  boxShadow: 'var(--shadow-md)',
                  border: '1px solid var(--color-border)',
                }}>
                  <h3 style={{ fontSize: 13, color: 'var(--color-text-secondary)', margin: '0 0 8px 0', fontWeight: 600 }}>
                    Pages ({numPages})
                  </h3>
                  <div style={{ display: 'flex', gap: 8, overflow: 'auto', paddingBottom: 4 }}>
                    {Array.from({ length: numPages }, (_, i) => (
                      <div key={i} style={{ flexShrink: 0, textAlign: 'center' }}>
                        <img
                          src={thumbnailUrl(jobId!, i + 1)}
                          alt={`Page ${i + 1}`}
                          style={{
                            width: 120, borderRadius: 'var(--radius-md)',
                            border: '1px solid var(--color-border)',
                            boxShadow: 'var(--shadow-sm)',
                          }}
                        />
                        <div style={{ fontSize: 10, color: 'var(--color-text-muted)', marginTop: 2 }}>Page {i + 1}</div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {batchResults.length > 0 && (
                <div style={{
                  background: 'var(--color-surface)', borderRadius: 'var(--radius-xl)', padding: '12px 16px',
                  boxShadow: 'var(--shadow-md)',
                  border: '1px solid var(--color-border)',
                }}>
                  <h3 style={{ fontSize: 13, color: 'var(--color-text-secondary)', margin: '0 0 8px 0', fontWeight: 600 }}>
                    Batch Submitted ({batchResults.length} items)
                  </h3>
                  <div style={{ fontSize: 12, display: 'flex', flexDirection: 'column', gap: 4 }}>
                    {batchResults.map((r, i) => (
                      <div key={i} style={{
                        display: 'flex', alignItems: 'center', gap: 8,
                        padding: '4px 8px', borderRadius: 'var(--radius-sm)',
                        background: r.status === 'error' ? 'var(--color-danger-light)' : 'var(--color-bg)',
                      }}>
                        <span>{r.type === 'pdf' ? '📄' : r.type === 'image_set' ? '🖼️' : '📦'}</span>
                        <span style={{ flex: 1, color: 'var(--color-text)', fontWeight: 500 }}>{r.filename || r.name}</span>
                        <span style={{
                          color: r.status === 'error' ? 'var(--color-danger)' : 'var(--color-success)',
                          fontWeight: 600,
                        }}>{r.status}</span>
                        {r.job_id && (
                          <span style={{ fontSize: 10, color: 'var(--color-text-muted)', fontFamily: 'var(--font-mono)' }}>
                            {r.job_id}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {currentStatus === 'incomplete' && (
                <div style={{
                  display: 'flex', alignItems: 'center', gap: 8,
                  padding: '12px 16px', borderRadius: 'var(--radius-lg)',
                  background: 'var(--color-warning-light)', border: '1px solid var(--color-warning-border)',
                }}>
                  <span style={{ fontSize: 18 }}>⚠️</span>
                  <div>
                    <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--color-warning-dark)' }}>
                      Page Validation Failed
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--color-warning-dark)', marginTop: 2, opacity: 0.8 }}>
                      {statusMsg || 'Document does not have the expected 6 pages.'}
                    </div>
                  </div>
                </div>
              )}

              {statusMsg && currentStatus !== 'incomplete' && (
                <div style={{
                  display: 'flex', alignItems: 'center', gap: 8,
                  padding: '10px 14px', borderRadius: 'var(--radius-lg)',
                  background: phase === 'error' ? 'var(--color-danger-light)' : 'var(--color-info-light)',
                  border: `1px solid ${phase === 'error' ? 'var(--color-danger-border)' : 'var(--color-info-border)'}`,
                }}>
                  <span style={{ fontSize: 16 }}>
                    {phase === 'error' ? '❌' : STATUS_ICON[currentStatus]?.emoji || '⏳'}
                  </span>
                  <span style={{
                    fontSize: 13, fontWeight: 500,
                    color: phase === 'error' ? 'var(--color-danger)' : 'var(--color-info)',
                  }}>
                    {statusMsg}
                  </span>
                </div>
              )}

              {logs.length > 0 && (
                <div style={{
                  background: 'var(--color-terminal-bg)', borderRadius: 'var(--radius-xl)',
                  border: '1px solid var(--color-terminal-header)', overflow: 'hidden',
                  boxShadow: '0 4px 16px rgba(0,0,0,0.2)',
                }}>
                  <div style={{
                    display: 'flex', alignItems: 'center', gap: 8,
                    padding: '8px 14px', background: 'var(--color-terminal-header)',
                    borderBottom: '1px solid var(--color-terminal-border)',
                  }}>
                    <div style={{ display: 'flex', gap: 5 }}>
                      <div style={{ width: 10, height: 10, borderRadius: '50%', background: '#ef4444' }} />
                      <div style={{ width: 10, height: 10, borderRadius: '50%', background: '#eab308' }} />
                      <div style={{ width: 10, height: 10, borderRadius: '50%', background: '#22c55e' }} />
                    </div>
                    <span style={{ fontSize: 11, color: 'var(--color-text-secondary)', fontFamily: 'var(--font-mono)' }}>
                      pipeline.log
                    </span>
                    {phase === 'uploading' && (
                      <span style={{ fontSize: 10, color: '#eab308', fontFamily: 'var(--font-mono)', marginLeft: 'auto' }}>
                        ● uploading
                      </span>
                    )}
                  </div>
                  <div style={{
                    padding: '10px 14px', maxHeight: 240, overflow: 'auto',
                    fontFamily: 'var(--font-mono)',
                    fontSize: 12, lineHeight: 1.65,
                  }}>
                    {logs.map((entry, i) => (
                      <div key={i} style={{
                        color: i === logs.length - 1 ? '#e2e8f0' : '#64748b',
                      }}>
                        <span style={{ color: '#475569' }}>{entry.t}</span>
                        {' '}{entry.msg}
                      </div>
                    ))}
                    <div ref={logEndRef} />
                  </div>
                </div>
              )}

              {phase === 'error' && (
                <div style={{ display: 'flex', gap: 8, justifyContent: 'center' }}>
                  {jobId ? (
                    <button onClick={async () => {
                      setPhase('uploading');
                      addLog(`🔄 Retrying job ${jobId} from checkpoint...`);
                      try {
                        const { job_id } = await retryJob(jobId);
                        addLog(`✅ Retry started. Job ID: ${job_id}`);
                        setPhase('processing');
                        startRef.current = Date.now();
                        stopPoll();
                        pollRef.current = setInterval(() => poll(job_id), POLL_INTERVAL);
                      } catch (e: any) {
                        setPhase('error');
                        addLog(`❌ Retry failed: ${e.message}`);
                      }
                    }}
                      style={{
                        padding: '10px 24px', fontSize: 14, fontWeight: 600,
                        border: 'none', borderRadius: 'var(--radius-lg)', cursor: 'pointer',
                        background: 'var(--color-success)', color: '#fff',
                        transition: 'all var(--transition-fast)',
                        boxShadow: '0 2px 8px rgba(22,163,74,0.3)',
                      }}
                      onMouseEnter={(e) => { e.currentTarget.style.filter = 'brightness(1.05)'; }}
                      onMouseLeave={(e) => { e.currentTarget.style.filter = 'none'; }}>
                      Resume from Checkpoint
                    </button>
                  ) : null}
                  <button onClick={() => {
                    setPhase('idle'); setLogs([]); setStatusMsg('');
                    setJobId(null); setNumPages(0); setFiles([]); setUploadQueue([]);
                    setProgress(0); setCurrentStatus(''); setIsUploadingBatch(false);
                    setBatchResults([]);
                  }}
                    style={{
                      padding: '10px 24px', fontSize: 14, fontWeight: 600,
                      border: 'none', borderRadius: 'var(--radius-lg)', cursor: 'pointer',
                      background: 'var(--color-primary-gradient)', color: '#fff',
                      boxShadow: 'var(--shadow-primary)',
                      transition: 'all var(--transition-fast)',
                    }}
                    onMouseEnter={(e) => { e.currentTarget.style.boxShadow = 'var(--shadow-primary-lg)'; e.currentTarget.style.filter = 'brightness(1.05)'; }}
                    onMouseLeave={(e) => { e.currentTarget.style.boxShadow = 'var(--shadow-primary)'; e.currentTarget.style.filter = 'none'; }}>
                    Start Over
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {showDedupDialog && dedupInfo && (
        <div style={{
          position: 'fixed', inset: 0, background: 'rgba(15, 23, 42, 0.5)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          zIndex: 1000, animation: 'fadeIn 0.15s ease',
          backdropFilter: 'blur(4px)',
        }}>
          <div style={{
            background: 'var(--color-surface)', borderRadius: 'var(--radius-xl)', padding: 28,
            maxWidth: 440, width: '90vw',
            boxShadow: 'var(--shadow-2xl)',
            animation: 'scaleIn 0.2s ease',
          }}>
            <div style={{
              width: 48, height: 48, borderRadius: 'var(--radius-lg)',
              background: 'var(--color-warning-light)',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              margin: '0 auto 12px',
              fontSize: 24,
            }}>📄</div>
            <h3 style={{ fontSize: 17, fontWeight: 600, color: 'var(--color-text)', margin: '0 0 4px 0', textAlign: 'center' }}>
              PDF Already Uploaded
            </h3>
            <p style={{ fontSize: 13, color: 'var(--color-text-secondary)', textAlign: 'center', margin: '0 0 20px 0', lineHeight: 1.5 }}>
              {dedupInfo.message}
            </p>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'center' }}>
              <button onClick={handleDedupView}
                style={{
                  padding: '8px 20px', fontSize: 13, fontWeight: 600,
                  border: 'none', borderRadius: 'var(--radius-md)', cursor: 'pointer',
                  background: 'var(--color-primary-gradient)', color: '#fff',
                  boxShadow: 'var(--shadow-primary)',
                  transition: 'all var(--transition-fast)',
                }}
                onMouseEnter={(e) => { e.currentTarget.style.boxShadow = 'var(--shadow-primary-lg)'; e.currentTarget.style.filter = 'brightness(1.05)'; }}
                onMouseLeave={(e) => { e.currentTarget.style.boxShadow = 'var(--shadow-primary)'; e.currentTarget.style.filter = 'none'; }}>
                View Existing Results
              </button>
              <button onClick={handleDedupContinue}
                style={{
                  padding: '8px 20px', fontSize: 13, fontWeight: 600,
                  border: '1px solid var(--color-border-hover)', borderRadius: 'var(--radius-md)',
                  background: 'var(--color-surface)', cursor: 'pointer',
                  color: 'var(--color-text-tertiary)',
                  transition: 'all var(--transition-fast)',
                }}
                onMouseEnter={(e) => { e.currentTarget.style.borderColor = 'var(--color-text-muted)'; e.currentTarget.style.background = 'var(--color-surface-hover)'; }}
                onMouseLeave={(e) => { e.currentTarget.style.borderColor = 'var(--color-border-hover)'; e.currentTarget.style.background = 'var(--color-surface)'; }}>
                Skip & Continue
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
}
