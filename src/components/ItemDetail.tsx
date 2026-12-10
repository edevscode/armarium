import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type MouseEvent,
  type TouchEvent,
} from 'react';
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FileText,
  Film,
  Image as ImageIcon,
  Lock,
  MoreVertical,
  Music,
  Paperclip,
  Plus,
  RefreshCw,
} from 'lucide-react';
import type {
  BlockKind,
  CabinetFolder,
  CabinetItem,
  DrawerDefinition,
  ItemBlock,
} from '../types/armarium';
import type { CloudinaryUploadResult } from '../lib/cloudinaryService';
import { generateStrongSecret } from '../lib/passphraseGenerator';
import { CopyButton, SecretFieldRow, SecretTextBlock, copyToClipboard } from './details/CopyField';
import { ContextMenu, type ContextMenuItem, type ContextMenuState } from './ContextMenu';
import { useConfirm } from './ConfirmDialog';

interface ItemDetailProps {
  item: CabinetItem;
  drawer: DrawerDefinition;
  folderPath: CabinetFolder[];
  isDraft?: boolean;
  isSavingDraft?: boolean;
  isLoadingBlocks?: boolean;
  loadError?: string | null;
  onRetryLoadBlocks?: () => void;
  autoFocusTitle?: boolean;
  onBackToExplorer: () => void;
  onBackToCabinet: () => void;
  onNavigateFolder: (folderId: string | null) => void;
  onTitleChange: (item: CabinetItem, nextTitle: string) => void;
  onUpdateItem: (updated: CabinetItem) => Promise<boolean> | boolean;
  onSaveDraft?: () => void;
  onDeleteItem: (itemId: string) => void;
  onCutItem: () => void;
  onCopyItem: () => void;
  onUploadAttachment: (
    file: File,
    onProgress: (percent: number) => void
  ) => Promise<CloudinaryUploadResult>;
  onRollbackAttachment: (publicId: string) => Promise<void>;
  onDecryptAttachment: (
    block: ItemBlock
  ) => Promise<{ blob: Blob; fileName: string; mimeType: string }>;
  onDeleteAttachment: (block: ItemBlock) => Promise<void>;
}

function isSafeHttpUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!/^https?:\/\/\S+$/i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function isSafeAttachmentUrl(value: string | undefined): value is string {
  if (!value) return false;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === 'https:' && parsed.hostname === 'res.cloudinary.com';
  } catch {
    return false;
  }
}

function getFileMediaKind(block: ItemBlock): 'image' | 'video' | 'audio' | 'file' {
  if (!isSafeAttachmentUrl(block.fileUrl)) return 'file';
  const mime = (block.mimeType ?? '').toLowerCase();
  const name = block.value.toLowerCase();

  // Never inline-preview PDFs or active web content (SVG, HTML, XML, scripts)
  if (
    mime === 'application/pdf' ||
    mime.includes('svg') ||
    mime.includes('xml') ||
    mime.includes('html') ||
    mime.includes('javascript') ||
    /\.(pdf|svg|html?|xhtml|m?js|xml)$/i.test(name)
  ) {
    return 'file';
  }

  if (mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|avif|bmp)$/i.test(name)) {
    return 'image';
  }
  if (mime.startsWith('audio/') || /\.(mp3|wav|ogg|m4a|flac|aac)$/i.test(name)) {
    return 'audio';
  }
  if (mime.startsWith('video/') || /\.(mp4|webm|mov|m4v|ogv)$/i.test(name)) {
    return 'video';
  }
  return 'file';
}

type RenderGroup =
  | { type: 'fields'; blocks: ItemBlock[] }
  | { type: 'single'; block: ItemBlock };

function groupBlocks(blocks: ItemBlock[]): RenderGroup[] {
  const groups: RenderGroup[] = [];
  for (const block of blocks) {
    if (block.kind === 'field') {
      const last = groups[groups.length - 1];
      if (last && last.type === 'fields') {
        last.blocks.push(block);
      } else {
        groups.push({ type: 'fields', blocks: [block] });
      }
    } else {
      groups.push({ type: 'single', block });
    }
  }
  return groups;
}

export function ItemDetail({
  item,
  drawer,
  folderPath,
  isDraft = false,
  isSavingDraft = false,
  isLoadingBlocks = false,
  loadError = null,
  onRetryLoadBlocks,
  autoFocusTitle = false,
  onBackToExplorer,
  onBackToCabinet,
  onNavigateFolder,
  onTitleChange,
  onUpdateItem,
  onSaveDraft,
  onDeleteItem,
  onCutItem,
  onCopyItem,
  onUploadAttachment,
  onRollbackAttachment,
  onDecryptAttachment,
  onDeleteAttachment,
}: ItemDetailProps) {
  const confirm = useConfirm();
  const titleInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const longPressTimer = useRef<number | null>(null);
  const latestItemRef = useRef(item);
  latestItemRef.current = item;
  const [draftError, setDraftError] = useState<string | null>(null);

  // Composer state for adding a new block
  const [composerKind, setComposerKind] = useState<BlockKind | null>(null);
  const [composerSecret, setComposerSecret] = useState(false);
  const [composerRevealSecret, setComposerRevealSecret] = useState(false);
  const [draftLabel, setDraftLabel] = useState('');
  const [draftValue, setDraftValue] = useState('');

  // File upload feedback
  const [isUploading, setIsUploading] = useState(false);
  const [uploadStatus, setUploadStatus] = useState<{
    index: number;
    total: number;
    fileName: string;
    percent: number;
  } | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);

  // On-demand decrypted Blob URLs for Phase 4 encrypted attachments (revoked on hide/unmount/lock)
  const [decryptedPreviews, setDecryptedPreviews] = useState<Record<string, string>>({});
  const decryptedPreviewsRef = useRef<Record<string, string>>({});
  decryptedPreviewsRef.current = decryptedPreviews;
  const [busyAttachments, setBusyAttachments] = useState<Record<string, 'preview' | 'download'>>(
    {}
  );
  const [attachmentErrors, setAttachmentErrors] = useState<Record<string, string>>({});
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    const revokeAllPreviews = () => {
      const urls = Object.values(decryptedPreviewsRef.current);
      if (urls.length === 0) return;
      for (const url of urls) {
        URL.revokeObjectURL(url);
      }
      decryptedPreviewsRef.current = {};
      if (mountedRef.current) {
        setDecryptedPreviews({});
      }
    };

    const handleVisibilityChange = () => {
      if (document.hidden) {
        revokeAllPreviews();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      mountedRef.current = false;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      revokeAllPreviews();
    };
  }, []);

  // Inline editing state for an existing block (triggered via right-click -> Edit)
  const [editingBlockId, setEditingBlockId] = useState<string | null>(null);
  const [editLabel, setEditLabel] = useState('');
  const [editValue, setEditValue] = useState('');
  const [editSecret, setEditSecret] = useState(false);
  const [editRevealSecret, setEditRevealSecret] = useState(false);

  // Auto-hide revealed secrets in composer / inline edit after 15s or on tab switch
  useEffect(() => {
    const anyRevealed =
      (Boolean(editingBlockId) && editSecret && editRevealSecret) ||
      ((composerKind === 'field' || composerKind === 'text') &&
        composerSecret &&
        composerRevealSecret);
    if (!anyRevealed) return;

    const hideAll = () => {
      setEditRevealSecret(false);
      setComposerRevealSecret(false);
    };

    const timer = window.setTimeout(hideAll, 15_000);
    const onVisibility = () => {
      if (document.hidden) hideAll();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [editingBlockId, editSecret, editRevealSecret, composerKind, composerSecret, composerRevealSecret]);

  // Right-click context menu state
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);

  const today = () => new Date().toISOString().slice(0, 10);

  const clearLongPress = () => {
    if (longPressTimer.current !== null) {
      window.clearTimeout(longPressTimer.current);
      longPressTimer.current = null;
    }
  };

  const makeTouchHandlers = (openAt: (x: number, y: number) => void) => ({
    onTouchStart: (e: TouchEvent) => {
      const touch = e.touches[0];
      if (!touch) return;
      const { clientX, clientY } = touch;
      clearLongPress();
      longPressTimer.current = window.setTimeout(() => {
        openAt(clientX, clientY);
      }, 450);
    },
    onTouchEnd: clearLongPress,
    onTouchMove: clearLongPress,
    onTouchCancel: clearLongPress,
  });

  const closeComposer = () => {
    setComposerKind(null);
    setComposerSecret(false);
    setComposerRevealSecret(false);
    setDraftLabel('');
    setDraftValue('');
  };

  const openComposer = (kind: BlockKind, secret = false) => {
    closeEditingBlock();
    setUploadError(null);
    setComposerKind(kind);
    setComposerSecret(secret);
    setComposerRevealSecret(false);
    setDraftLabel('');
    setDraftValue('');
  };

  const handleGenerateSecretValue = () => {
    setDraftValue(generateStrongSecret(24));
    setComposerRevealSecret(true);
  };

  const handleAddBlock = async (e: FormEvent) => {
    e.preventDefault();
    if (!composerKind) return;
    const cleanValue = draftValue.trim();
    const cleanLabel = draftLabel.trim();

    if (composerKind === 'field' && (!cleanLabel || !cleanValue)) return;
    if (composerKind === 'text' && !cleanValue) return;

    const nextBlock: ItemBlock = {
      id: crypto.randomUUID(),
      kind: composerKind,
      label: cleanLabel,
      value: cleanValue,
      secret: composerKind === 'field' || composerKind === 'text' ? composerSecret : undefined,
    };

    const current = latestItemRef.current;
    const updatedItem: CabinetItem = {
      ...current,
      title: isDraft && !current.title.trim() ? 'Untitled' : current.title,
      blocks: [...current.blocks, nextBlock],
      updatedAt: today(),
    };
    const saved = await onUpdateItem(updatedItem);
    if (!saved) return;

    latestItemRef.current = updatedItem;
    closeComposer();
  };

  const handleAttachFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length === 0) return;

    setUploadError(null);
    setIsUploading(true);
    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        setUploadStatus({
          index: i + 1,
          total: files.length,
          fileName: file.name,
          percent: 0,
        });

        const uploaded = await onUploadAttachment(file, (percent) => {
          if (!mountedRef.current) return;
          setUploadStatus({
            index: i + 1,
            total: files.length,
            fileName: file.name,
            percent,
          });
        });

        // If user navigated away or locked vault while upload was in flight, roll back orphan blob
        if (!mountedRef.current) {
          void onRollbackAttachment(uploaded.publicId);
          return;
        }

        const nextBlock: ItemBlock = {
          id: crypto.randomUUID(),
          kind: 'file',
          label: 'Attachment',
          value: uploaded.fileName,
          fileMeta: uploaded.fileMeta,
          fileUrl: uploaded.fileUrl,
          publicId: uploaded.publicId,
          resourceType: uploaded.resourceType,
          mimeType: uploaded.mimeType,
          encryptedFile: uploaded.encryptedFile,
          blobId: uploaded.blobId,
          fileKey: uploaded.fileKey,
          fileIv: uploaded.fileIv,
          fileSizeBytes: uploaded.fileSizeBytes,
          cipherSizeBytes: uploaded.cipherSizeBytes,
        };

        const current = latestItemRef.current;
        const updatedItem: CabinetItem = {
          ...current,
          title: isDraft && !current.title.trim() ? 'Untitled' : current.title,
          blocks: [...current.blocks, nextBlock],
          updatedAt: today(),
        };
        latestItemRef.current = updatedItem;
        const saved = await onUpdateItem(updatedItem);
        if (!saved) {
          latestItemRef.current = current;
          void onRollbackAttachment(uploaded.publicId);
          throw new Error(
            'Could not save the item after uploading. The attachment upload was rolled back.'
          );
        }
      }
    } catch (err) {
      setUploadError(
        err instanceof Error ? err.message : 'File upload failed. Check Cloudinary setup.'
      );
    } finally {
      setIsUploading(false);
      setUploadStatus(null);
    }
  };

  const closeEditingBlock = () => {
    setEditingBlockId(null);
    setEditLabel('');
    setEditValue('');
    setEditSecret(false);
    setEditRevealSecret(false);
  };

  const startEditingBlock = (block: ItemBlock) => {
    setComposerKind(null);
    setEditingBlockId(block.id);
    setEditLabel(block.label);
    setEditValue(block.value);
    setEditSecret(Boolean(block.secret));
    setEditRevealSecret(false);
  };

  const handleSaveEdit = (e: FormEvent, block: ItemBlock) => {
    e.preventDefault();
    const cleanValue = editValue.trim();
    if (!cleanValue) return;

    void onUpdateItem({
      ...item,
      blocks: item.blocks.map((b) =>
        b.id === block.id
          ? {
              ...b,
              label: editLabel.trim(),
              value: cleanValue,
              secret: b.kind === 'field' || b.kind === 'text' ? editSecret : undefined,
            }
          : b
      ),
      updatedAt: today(),
    });
    closeEditingBlock();
  };

  const handleDuplicateBlock = (block: ItemBlock) => {
    const idx = item.blocks.findIndex((b) => b.id === block.id);
    const clone: ItemBlock = {
      ...block,
      id: crypto.randomUUID(),
    };
    const nextBlocks = [...item.blocks];
    nextBlocks.splice(idx + 1, 0, clone);
    onUpdateItem({
      ...item,
      blocks: nextBlocks,
      updatedAt: today(),
    });
  };

  const handleToggleSecret = (block: ItemBlock) => {
    onUpdateItem({
      ...item,
      blocks: item.blocks.map((b) =>
        b.id === block.id ? { ...b, secret: !b.secret } : b
      ),
      updatedAt: today(),
    });
  };

  const revokePreviewForBlock = (blockId: string) => {
    const existing = decryptedPreviewsRef.current[blockId];
    if (existing) {
      URL.revokeObjectURL(existing);
      setDecryptedPreviews((prev) => {
        if (!(blockId in prev)) return prev;
        const next = { ...prev };
        delete next[blockId];
        return next;
      });
    }
  };

  const handleToggleEncryptedPreview = async (block: ItemBlock) => {
    if (decryptedPreviewsRef.current[block.id]) {
      revokePreviewForBlock(block.id);
      return;
    }

    setAttachmentErrors((prev) => {
      if (!(block.id in prev)) return prev;
      const next = { ...prev };
      delete next[block.id];
      return next;
    });
    setBusyAttachments((prev) => ({ ...prev, [block.id]: 'preview' }));

    try {
      const { blob } = await onDecryptAttachment(block);
      const url = URL.createObjectURL(blob);
      if (!mountedRef.current) {
        URL.revokeObjectURL(url);
        return;
      }
      setDecryptedPreviews((prev) => {
        if (prev[block.id]) URL.revokeObjectURL(prev[block.id]);
        return { ...prev, [block.id]: url };
      });
    } catch (err) {
      if (mountedRef.current) {
        setAttachmentErrors((prev) => ({
          ...prev,
          [block.id]:
            err instanceof Error ? err.message : 'Unable to decrypt attachment preview.',
        }));
      }
    } finally {
      if (mountedRef.current) {
        setBusyAttachments((prev) => {
          const next = { ...prev };
          delete next[block.id];
          return next;
        });
      }
    }
  };

  const handleDownloadEncryptedFile = async (block: ItemBlock) => {
    setAttachmentErrors((prev) => {
      if (!(block.id in prev)) return prev;
      const next = { ...prev };
      delete next[block.id];
      return next;
    });
    setBusyAttachments((prev) => ({ ...prev, [block.id]: 'download' }));

    try {
      const { blob, fileName } = await onDecryptAttachment(block);
      if (!mountedRef.current) return;
      const url = URL.createObjectURL(blob);
      try {
        const link = document.createElement('a');
        link.href = url;
        link.download = fileName;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
      } finally {
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch (err) {
      if (mountedRef.current) {
        setAttachmentErrors((prev) => ({
          ...prev,
          [block.id]: err instanceof Error ? err.message : 'Unable to decrypt attachment.',
        }));
      }
    } finally {
      if (mountedRef.current) {
        setBusyAttachments((prev) => {
          const next = { ...prev };
          delete next[block.id];
          return next;
        });
      }
    }
  };

  const handleRemoveBlock = async (block: ItemBlock) => {
    const targetName = block.label || (block.kind === 'file' ? block.value : 'this entry');
    const isFile = block.kind === 'file';
    const ok = await confirm({
      eyebrow: isFile ? 'Remove Attachment' : 'Remove Entry',
      title: `Delete "${targetName}"?`,
      description: isFile
        ? 'This file attachment will be permanently removed from this item and deleted from storage.'
        : block.secret
          ? 'This hidden secret will be permanently deleted from this item and cannot be recovered.'
          : 'This entry will be permanently removed from this item.',
      confirmLabel: isFile ? 'Delete File' : 'Delete Entry',
      tone: 'danger',
    });
    if (!ok) return;

    revokePreviewForBlock(block.id);
    if (editingBlockId === block.id) closeEditingBlock();
    const saved = await onUpdateItem({
      ...item,
      blocks: item.blocks.filter((b) => b.id !== block.id),
      updatedAt: today(),
    });
    if (saved && block.publicId) {
      void onDeleteAttachment(block);
    }
  };

  const openBlockContextMenu = (block: ItemBlock, x: number, y: number) => {
    const items: ContextMenuItem[] = [];

    if (block.kind === 'file' && block.encryptedFile) {
      const mediaKind = getFileMediaKind(block);
      if (mediaKind === 'image' || mediaKind === 'video' || mediaKind === 'audio') {
        items.push({
          id: 'toggle-encrypted-preview',
          label: decryptedPreviewsRef.current[block.id] ? 'Hide Preview' : 'Decrypt & Preview',
          onSelect: () => {
            void handleToggleEncryptedPreview(block);
          },
        });
      }
      items.push({
        id: 'download-encrypted-file',
        label: 'Decrypt & Download',
        onSelect: () => {
          void handleDownloadEncryptedFile(block);
        },
      });
    } else if (block.kind === 'file' && isSafeAttachmentUrl(block.fileUrl)) {
      const url = block.fileUrl.trim();
      items.push({
        id: 'open-file',
        label: 'Open File',
        onSelect: () => {
          window.open(url, '_blank', 'noopener,noreferrer');
        },
      });
      items.push({
        id: 'copy-url',
        label: 'Copy URL',
        onSelect: () => {
          void copyToClipboard(url);
        },
      });
    }

    items.push({
      id: 'copy-value',
      label: block.kind === 'file' ? 'Copy Filename' : 'Copy Value',
      shortcut: 'Ctrl+C',
      onSelect: () => {
        void copyToClipboard(block.value, { sensitive: Boolean(block.secret) });
      },
    });

    if (block.kind !== 'file') {
      items.push({
        id: 'edit-block',
        label: 'Edit',
        separatorBefore: true,
        onSelect: () => startEditingBlock(block),
      });
    }

    if (block.kind === 'field' || block.kind === 'text') {
      items.push({
        id: 'toggle-secret',
        label: block.secret
          ? block.kind === 'text'
            ? 'Show as Plain Text'
            : 'Show as Plain Field'
          : 'Hide as Secret',
        onSelect: () => handleToggleSecret(block),
      });
    }

    if (block.kind !== 'file') {
      items.push({
        id: 'duplicate-block',
        label: 'Duplicate',
        onSelect: () => handleDuplicateBlock(block),
      });
    }

    items.push({
      id: 'delete-block',
      label: 'Delete',
      shortcut: 'Del',
      danger: true,
      separatorBefore: true,
      onSelect: () => {
        void handleRemoveBlock(block);
      },
    });

    setContextMenu({
      x,
      y,
      header: block.label || (block.kind === 'file' ? block.value : 'Entry'),
      targetId: `block:${block.id}`,
      items,
    });
  };

  const triggerSaveDraft = () => {
    if (!item.title.trim()) {
      setDraftError('Enter a title before saving.');
      titleInputRef.current?.focus();
      return;
    }
    setDraftError(null);
    onSaveDraft?.();
  };

  // Ctrl+S / Cmd+S saves a draft immediately
  useEffect(() => {
    if (!isDraft) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (!isSavingDraft && !isUploading) {
          if (!item.title.trim()) {
            setDraftError('Enter a title before saving.');
            titleInputRef.current?.focus();
          } else {
            setDraftError(null);
            onSaveDraft?.();
          }
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isDraft, isSavingDraft, isUploading, item.title, onSaveDraft]);

  const openSheetMenuAt = (x: number, y: number) => {
    const canEditBlocks = isDraft || (!isLoadingBlocks && !loadError && Boolean(item.blocksLoaded));
    const items: ContextMenuItem[] = canEditBlocks
      ? [
          {
            id: 'add-field',
            label: 'New Field',
            onSelect: () => openComposer('field', false),
          },
          {
            id: 'add-secret',
            label: 'New Secret',
            onSelect: () => openComposer('field', true),
          },
          {
            id: 'add-text',
            label: 'New Text',
            onSelect: () => openComposer('text', false),
          },
          {
            id: 'add-file',
            label: 'Attach File',
            onSelect: () => fileInputRef.current?.click(),
          },
        ]
      : [];

    if (isDraft) {
      items.push({
        id: 'save-draft',
        label: 'Save',
        shortcut: 'Ctrl+S',
        separatorBefore: true,
        onSelect: triggerSaveDraft,
      });
    } else {
      items.push(
        {
          id: 'cut-item',
          label: 'Cut Item',
          shortcut: 'Ctrl+X',
          separatorBefore: true,
          onSelect: onCutItem,
        },
        {
          id: 'copy-item',
          label: 'Copy Item',
          shortcut: 'Ctrl+C',
          onSelect: onCopyItem,
        },
        {
          id: 'delete-item',
          label: 'Delete Item',
          shortcut: 'Del',
          danger: true,
          separatorBefore: true,
          onSelect: () => onDeleteItem(item.id),
        }
      );
    }

    setContextMenu({
      x,
      y,
      header: item.title || (isDraft ? 'Unsaved Draft' : 'Untitled'),
      items,
    });
  };

  const openSheetContextMenu = (e: MouseEvent) => {
    e.preventDefault();
    openSheetMenuAt(e.clientX, e.clientY);
  };

  const grouped = groupBlocks(item.blocks);
  const blocksReady = isDraft || (!isLoadingBlocks && !loadError && Boolean(item.blocksLoaded));
  const displayedEntryCount = blocksReady ? item.blocks.length : item.blockCount;

  return (
    <main
      className="animate-folio flex-1 overflow-y-auto bg-cabinet"
      onContextMenu={openSheetContextMenu}
    >
      <div className="mx-auto max-w-[960px] px-2.5 py-2.5 sm:px-6 sm:py-5 md:py-7">
        <div className="overflow-hidden border border-rule-strong bg-folio">
          {/* Clean Explorer Path Bar */}
          <div className="flex items-center justify-between gap-1.5 border-b border-rule px-2.5 py-2 sm:flex-wrap sm:gap-3 sm:px-6 sm:py-3">
            <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2">
              <button
                type="button"
                onClick={onBackToExplorer}
                aria-label="Back to folder"
                title="Back"
                className="inline-flex h-8 shrink-0 items-center gap-1.5 border border-rule bg-drawer px-2 font-mono text-[10.5px] font-medium tracking-[0.08em] text-ink uppercase transition-colors hover:border-ink sm:h-8.5 sm:px-2.5"
              >
                <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.7} />
                <span className="hidden sm:inline">Back</span>
              </button>

              <div className="flex h-8 min-w-0 flex-1 items-center overflow-x-auto border border-rule bg-drawer/65 px-2.5 font-mono text-[10.5px] whitespace-nowrap sm:h-8.5 sm:px-3 sm:text-[11px]">
                <nav aria-label="Item path" className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={onBackToCabinet}
                    className="text-ink-muted hover:text-ink"
                  >
                    Cabinet
                  </button>
                  <ChevronRight className="h-3 w-3 shrink-0 text-ink-muted" strokeWidth={1.6} />
                  <button
                    type="button"
                    onClick={() => onNavigateFolder(null)}
                    className="tracking-[0.08em] text-ink-secondary uppercase hover:text-sienna"
                  >
                    {drawer.code} {drawer.label}
                  </button>
                  {folderPath.map((folder) => (
                    <span key={folder.id} className="inline-flex items-center gap-1.5">
                      <ChevronRight
                        className="h-3 w-3 shrink-0 text-ink-muted"
                        strokeWidth={1.6}
                      />
                      <button
                        type="button"
                        onClick={() => onNavigateFolder(folder.id)}
                        className="text-ink-secondary hover:text-sienna"
                      >
                        {folder.name}
                      </button>
                    </span>
                  ))}
                  <ChevronRight className="h-3 w-3 shrink-0 text-ink-muted" strokeWidth={1.6} />
                  <span className="font-medium text-ink">
                    {item.title || (isDraft ? 'New Item' : 'Untitled')}
                  </span>
                </nav>
              </div>
            </div>

            {isDraft ? (
              <button
                type="button"
                disabled={isSavingDraft || isUploading}
                onClick={triggerSaveDraft}
                className="inline-flex h-8 shrink-0 items-center gap-1 rounded-[2px] bg-ink px-2.5 font-mono text-[10px] font-medium tracking-[0.08em] text-folio uppercase transition-colors hover:bg-[#2E2B26] disabled:cursor-not-allowed disabled:opacity-55 sm:h-8.5 sm:gap-1.5 sm:px-3 sm:text-[10.5px]"
              >
                <Check className="h-3.5 w-3.5" strokeWidth={1.8} />
                <span>{isSavingDraft ? 'Saving...' : 'Save'}</span>
              </button>
            ) : (
              <>
                <span className="hidden shrink-0 font-mono text-[10.5px] text-ink-muted tabular-nums sm:inline">
                  {item.updatedAt}
                </span>
                <button
                  type="button"
                  aria-label="Item options"
                  onClick={(e) => {
                    e.stopPropagation();
                    const rect = e.currentTarget.getBoundingClientRect();
                    openSheetMenuAt(rect.right, rect.bottom);
                  }}
                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center border border-rule bg-drawer text-ink-muted hover:border-ink hover:text-ink sm:hidden"
                >
                  <MoreVertical className="h-3.5 w-3.5" strokeWidth={1.7} />
                </button>
              </>
            )}
          </div>

          {/* Archival Sheet Body */}
          <div className="px-3.5 py-4 sm:px-9 sm:py-7 md:py-10">
            <div className="mx-auto max-w-[760px] space-y-4 sm:space-y-6">
              {/* Inline Editable Title */}
              <header className="border-b border-rule pb-3 sm:pb-4">
                <input
                  ref={titleInputRef}
                  type="text"
                  autoFocus={autoFocusTitle}
                  value={item.title}
                  onChange={(e) => {
                    if (draftError) setDraftError(null);
                    onTitleChange(item, e.target.value);
                  }}
                  placeholder="Title"
                  aria-label="Item title"
                  className="w-full bg-transparent font-serif text-[22px] leading-tight font-medium tracking-[-0.01em] text-ink placeholder:text-ink-muted/60 focus:outline-none sm:text-[32px] md:text-[36px]"
                />
                {draftError && (
                  <p role="alert" className="mt-2 font-mono text-[11px] text-sienna">
                    {draftError}
                  </p>
                )}
              </header>

              {uploadError && (
                <div
                  role="alert"
                  className="border border-sienna/40 bg-sienna-soft/70 px-3.5 py-2.5 text-[12.5px] text-sienna"
                >
                  {uploadError}
                </div>
              )}

              {/* Freeform Content Blocks (Right-click any entry for actions) */}
              {!isDraft && isLoadingBlocks ? (
                <div className="border border-rule bg-drawer/40 px-6 py-12 text-center">
                  <p className="font-mono text-[11px] tracking-[0.14em] text-ink-muted uppercase">
                    Decrypting item entries...
                  </p>
                </div>
              ) : !isDraft && loadError ? (
                <div
                  role="alert"
                  className="border border-sienna/40 bg-sienna-soft/55 px-5 py-4 text-[13px] text-sienna"
                >
                  <p className="font-medium">Unable to decrypt this item</p>
                  <p className="mt-1 text-[12.5px] leading-relaxed">{loadError}</p>
                  {onRetryLoadBlocks && (
                    <button
                      type="button"
                      onClick={onRetryLoadBlocks}
                      className="mt-3 border border-sienna/50 bg-folio px-3 py-1 font-mono text-[10px] tracking-[0.1em] text-sienna uppercase hover:border-sienna"
                    >
                      Retry Decryption
                    </button>
                  )}
                </div>
              ) : grouped.length > 0 ? (
                <div className="space-y-3 sm:space-y-5">
                  {grouped.map((group, groupIndex) => {
                    if (group.type === 'fields') {
                      return (
                        <div
                          key={`fields-${groupIndex}`}
                          className="divide-y divide-rule overflow-hidden border border-rule-strong bg-drawer/55"
                        >
                          {group.blocks.map((block) =>
                            editingBlockId === block.id ? (
                              <form
                                key={block.id}
                                onSubmit={(e) => handleSaveEdit(e, block)}
                                onContextMenu={(e) => e.stopPropagation()}
                                className="space-y-2.5 bg-folio p-3 sm:space-y-3 sm:p-4"
                              >
                                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[200px_minmax(0,1fr)]">
                                  <input
                                    type="text"
                                    required
                                    autoFocus
                                    value={editLabel}
                                    onChange={(e) => setEditLabel(e.target.value)}
                                    placeholder="Label"
                                    className="h-9 w-full min-w-0 rounded-[2px] border border-rule-strong bg-folio px-2.5 text-[13px] text-ink placeholder:text-ink-muted focus:border-ink focus:outline-none"
                                  />
                                  <div className="relative min-w-0">
                                    <input
                                      type={editSecret && !editRevealSecret ? 'password' : 'text'}
                                      required
                                      value={editValue}
                                      onChange={(e) => setEditValue(e.target.value)}
                                      placeholder="Value"
                                      className={`h-9 w-full rounded-[2px] border border-rule-strong bg-folio pl-2.5 font-mono text-[12.5px] text-ink placeholder:font-sans placeholder:text-ink-muted focus:border-ink focus:outline-none ${
                                        editSecret ? 'pr-9' : 'pr-2.5'
                                      }`}
                                    />
                                    {editSecret && (
                                      <button
                                        type="button"
                                        onClick={() => setEditRevealSecret((v) => !v)}
                                        aria-label={editRevealSecret ? 'Hide value' : 'Show value'}
                                        className="absolute top-1/2 right-2 -translate-y-1/2 p-1 text-ink-muted hover:text-ink"
                                      >
                                        {editRevealSecret ? (
                                          <EyeOff className="h-3.5 w-3.5" strokeWidth={1.6} />
                                        ) : (
                                          <Eye className="h-3.5 w-3.5" strokeWidth={1.6} />
                                        )}
                                      </button>
                                    )}
                                  </div>
                                </div>
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <label className="inline-flex items-center gap-2 text-[12px] text-ink-secondary">
                                    <input
                                      type="checkbox"
                                      checked={editSecret}
                                      onChange={(e) => {
                                        setEditSecret(e.target.checked);
                                        setEditRevealSecret(false);
                                      }}
                                      className="h-3.5 w-3.5 accent-ink"
                                    />
                                    Hide value
                                  </label>
                                  <div className="flex items-center gap-1.5">
                                    <button
                                      type="button"
                                      onClick={closeEditingBlock}
                                      className="border border-rule bg-drawer px-2.5 py-1 font-mono text-[10px] uppercase text-ink-secondary hover:border-ink"
                                    >
                                      Cancel
                                    </button>
                                    <button
                                      type="submit"
                                      className="rounded-[2px] bg-ink px-3 py-1 font-mono text-[10px] uppercase text-folio"
                                    >
                                      Save
                                    </button>
                                  </div>
                                </div>
                              </form>
                            ) : (
                              <div
                                key={block.id}
                                onContextMenu={(e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  openBlockContextMenu(block, e.clientX, e.clientY);
                                }}
                                {...makeTouchHandlers((x, y) => openBlockContextMenu(block, x, y))}
                                className={`transition-colors ${
                                  contextMenu?.targetId === `block:${block.id}`
                                    ? 'bg-drawer ring-1 ring-inset ring-sienna/45'
                                    : 'hover:bg-drawer/85'
                                }`}
                              >
                                {!block.secret && isSafeHttpUrl(block.value) ? (
                                  <div className="flex flex-col gap-1.5 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4 sm:px-4 sm:py-3.5">
                                    <div className="w-full min-w-0 sm:flex-1">
                                      {block.label && (
                                        <div className="wrap-anywhere font-mono text-[9.5px] tracking-[0.12em] text-ink-muted uppercase sm:text-[10px] sm:tracking-[0.14em]">
                                          {block.label}
                                        </div>
                                      )}
                                      <a
                                        href={block.value.trim()}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="mt-0.5 inline-block max-w-full wrap-anywhere font-mono text-[12.5px] leading-snug text-ink underline decoration-rule-strong underline-offset-4 hover:text-sienna hover:decoration-sienna sm:mt-1 sm:text-[13px]"
                                      >
                                        <span>{block.value}</span>
                                        <ExternalLink
                                          className="ml-1.5 inline h-3 w-3 shrink-0 align-[-1px]"
                                          strokeWidth={1.6}
                                        />
                                      </a>
                                    </div>
                                    <div className="flex shrink-0 items-center justify-between gap-1.5 sm:justify-end">
                                      <CopyButton value={block.value} />
                                      <button
                                        type="button"
                                        aria-label={`Options for ${block.label || 'link'}`}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          const rect = e.currentTarget.getBoundingClientRect();
                                          openBlockContextMenu(block, rect.right, rect.bottom);
                                        }}
                                        className="p-1 text-ink-muted hover:text-ink sm:hidden"
                                      >
                                        <MoreVertical className="h-3.5 w-3.5" strokeWidth={1.7} />
                                      </button>
                                    </div>
                                  </div>
                                ) : (
                                  <SecretFieldRow
                                    label={block.label}
                                    value={block.value}
                                    sensitive={Boolean(block.secret)}
                                    copyable
                                    monospace={
                                      Boolean(block.secret) || !block.value.includes(' ')
                                    }
                                    trailingAction={
                                      <button
                                        type="button"
                                        aria-label={`Options for ${block.label || 'field'}`}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          const rect = e.currentTarget.getBoundingClientRect();
                                          openBlockContextMenu(block, rect.right, rect.bottom);
                                        }}
                                        className="p-1 text-ink-muted hover:text-ink sm:hidden"
                                      >
                                        <MoreVertical className="h-3.5 w-3.5" strokeWidth={1.7} />
                                      </button>
                                    }
                                  />
                                )}
                              </div>
                            )
                          )}
                        </div>
                      );
                    }

                    const { block } = group;

                    if (block.kind === 'text') {
                      if (editingBlockId === block.id) {
                        const isMaskedEdit = editSecret && !editRevealSecret;
                        return (
                          <form
                            key={block.id}
                            onSubmit={(e) => handleSaveEdit(e, block)}
                            onContextMenu={(e) => e.stopPropagation()}
                            className="space-y-2.5 border border-rule-strong bg-drawer/50 p-3 sm:p-4"
                          >
                            <input
                              type="text"
                              value={editLabel}
                              onChange={(e) => setEditLabel(e.target.value)}
                              placeholder="Label (optional)"
                              className="h-9 w-full rounded-[2px] border border-rule bg-folio px-2.5 text-[13px] text-ink placeholder:text-ink-muted focus:border-ink focus:outline-none"
                            />
                            {isMaskedEdit ? (
                              <div className="flex flex-wrap items-center justify-between gap-2 rounded-[2px] border border-rule bg-folio px-3 py-3">
                                <span className="select-none font-mono text-[12.5px] tracking-[0.12em] text-ink-secondary">
                                  ••••••••••••
                                </span>
                                <button
                                  type="button"
                                  onClick={() => setEditRevealSecret(true)}
                                  className="inline-flex items-center gap-1 border border-rule-strong bg-drawer px-2.5 py-1 font-mono text-[10px] tracking-[0.06em] text-ink uppercase hover:border-ink"
                                >
                                  <Eye className="h-3 w-3" strokeWidth={1.6} />
                                  <span>Reveal to Edit</span>
                                </button>
                              </div>
                            ) : (
                              <div className="space-y-1.5">
                                {editSecret && (
                                  <div className="flex justify-end">
                                    <button
                                      type="button"
                                      onClick={() => setEditRevealSecret(false)}
                                      className="inline-flex items-center gap-1 font-mono text-[10px] tracking-[0.06em] text-ink-muted uppercase hover:text-ink"
                                    >
                                      <EyeOff className="h-3 w-3" strokeWidth={1.6} />
                                      <span>Hide Content</span>
                                    </button>
                                  </div>
                                )}
                                <textarea
                                  rows={5}
                                  required
                                  autoFocus
                                  value={editValue}
                                  onChange={(e) => setEditValue(e.target.value)}
                                  placeholder="Write anything..."
                                  className={`w-full rounded-[2px] border border-rule bg-folio px-3 py-2.5 leading-relaxed text-ink placeholder:text-ink-muted focus:border-ink focus:outline-none ${
                                    editSecret ? 'font-mono text-[12.5px]' : 'text-[13.5px]'
                                  }`}
                                />
                              </div>
                            )}
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <label className="inline-flex items-center gap-2 text-[12px] text-ink-secondary">
                                <input
                                  type="checkbox"
                                  checked={editSecret}
                                  onChange={(e) => {
                                    setEditSecret(e.target.checked);
                                    setEditRevealSecret(false);
                                  }}
                                  className="h-3.5 w-3.5 accent-ink"
                                />
                                Hide value
                              </label>
                              <div className="flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={closeEditingBlock}
                                  className="border border-rule bg-folio px-2.5 py-1 font-mono text-[10px] uppercase text-ink-secondary hover:border-ink"
                                >
                                  Cancel
                                </button>
                                <button
                                  type="submit"
                                  className="rounded-[2px] bg-ink px-3 py-1 font-mono text-[10px] uppercase text-folio"
                                >
                                  Save
                                </button>
                              </div>
                            </div>
                          </form>
                        );
                      }

                      return (
                        <div
                          key={block.id}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            openBlockContextMenu(block, e.clientX, e.clientY);
                          }}
                          {...makeTouchHandlers((x, y) => openBlockContextMenu(block, x, y))}
                          className={`min-w-0 overflow-hidden border px-3.5 py-3 transition-colors sm:px-5 sm:py-4 ${
                            contextMenu?.targetId === `block:${block.id}`
                              ? 'border-sienna bg-drawer/50 ring-1 ring-inset ring-sienna/35'
                              : 'border-rule bg-folio hover:border-rule-strong'
                          }`}
                        >
                          <SecretTextBlock
                            label={block.label}
                            value={block.value}
                            sensitive={Boolean(block.secret)}
                            trailingAction={
                              <button
                                type="button"
                                aria-label={`Options for ${block.label || 'text'}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  const rect = e.currentTarget.getBoundingClientRect();
                                  openBlockContextMenu(block, rect.right, rect.bottom);
                                }}
                                className="p-1 text-ink-muted hover:text-ink sm:hidden"
                              >
                                <MoreVertical className="h-3.5 w-3.5" strokeWidth={1.7} />
                              </button>
                            }
                          />
                        </div>
                      );
                    }

                    // File / Media block (Phase 4 Encrypted OR Option A Legacy Unencrypted)
                    const isEncryptedFile = Boolean(block.encryptedFile);
                    const safeFileUrl = isSafeAttachmentUrl(block.fileUrl)
                      ? block.fileUrl.trim()
                      : null;
                    const mediaKind = getFileMediaKind(block);
                    const canInlinePreview =
                      mediaKind === 'image' || mediaKind === 'video' || mediaKind === 'audio';
                    const decryptedUrl = isEncryptedFile ? decryptedPreviews[block.id] : undefined;
                    const busyAction = busyAttachments[block.id];
                    const blockError = attachmentErrors[block.id];
                    const MediaIcon =
                      mediaKind === 'image'
                        ? ImageIcon
                        : mediaKind === 'video'
                          ? Film
                          : mediaKind === 'audio'
                            ? Music
                            : FileText;

                    return (
                      <div
                        key={block.id}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          openBlockContextMenu(block, e.clientX, e.clientY);
                        }}
                        {...makeTouchHandlers((x, y) => openBlockContextMenu(block, x, y))}
                        className={`overflow-hidden border transition-colors ${
                          contextMenu?.targetId === `block:${block.id}`
                            ? 'border-sienna bg-drawer ring-1 ring-inset ring-sienna/35'
                            : 'border-rule-strong bg-drawer/60 hover:bg-drawer'
                        }`}
                      >
                        {/* Decrypted on-demand preview for Phase 4 encrypted image/video */}
                        {isEncryptedFile && decryptedUrl && mediaKind === 'image' && (
                          <div className="border-b border-rule bg-cabinet/60">
                            <img
                              src={decryptedUrl}
                              alt={block.value}
                              className="mx-auto max-h-[240px] w-full object-contain sm:max-h-[360px]"
                            />
                          </div>
                        )}

                        {isEncryptedFile && decryptedUrl && mediaKind === 'video' && (
                          <div className="border-b border-rule bg-ink">
                            <video
                              src={decryptedUrl}
                              controls
                              className="mx-auto max-h-[240px] w-full sm:max-h-[380px]"
                            />
                          </div>
                        )}

                        {/* Legacy unencrypted inline preview (Option A backward compatibility) */}
                        {!isEncryptedFile && mediaKind === 'image' && safeFileUrl && (
                          <a
                            href={safeFileUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="block border-b border-rule bg-cabinet/60"
                          >
                            <img
                              src={safeFileUrl}
                              alt={block.value}
                              loading="lazy"
                              referrerPolicy="no-referrer"
                              className="mx-auto max-h-[240px] w-full object-contain sm:max-h-[360px]"
                            />
                          </a>
                        )}

                        {!isEncryptedFile && mediaKind === 'video' && safeFileUrl && (
                          <div className="border-b border-rule bg-ink">
                            <video
                              src={safeFileUrl}
                              controls
                              preload="metadata"
                              className="mx-auto max-h-[240px] w-full sm:max-h-[380px]"
                            />
                          </div>
                        )}

                        <div className="flex flex-wrap items-center justify-between gap-2.5 px-3 py-2.5 sm:gap-3 sm:px-4 sm:py-3.5">
                          <div className="flex min-w-0 flex-1 items-center gap-2.5 sm:gap-3">
                            <div className="flex h-8 w-8 shrink-0 items-center justify-center border border-rule-strong bg-folio text-ink sm:h-9 sm:w-9">
                              <MediaIcon className="h-4 w-4" strokeWidth={1.5} />
                            </div>
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                                {block.label && (
                                  <span className="font-mono text-[9.5px] tracking-[0.12em] text-ink-muted uppercase sm:text-[10px] sm:tracking-[0.14em]">
                                    {block.label}
                                  </span>
                                )}
                                {isEncryptedFile ? (
                                  <span className="inline-flex items-center gap-1 border border-sage/35 bg-sage/10 px-1.5 py-0.5 font-mono text-[8.5px] tracking-[0.08em] text-sage uppercase sm:text-[9px] sm:tracking-[0.1em]">
                                    <Lock className="h-2.5 w-2.5" strokeWidth={1.8} />
                                    Encrypted
                                  </span>
                                ) : (
                                  <span className="inline-flex items-center border border-sienna/35 bg-sienna-soft/55 px-1.5 py-0.5 font-mono text-[8.5px] tracking-[0.08em] text-sienna uppercase sm:text-[9px] sm:tracking-[0.1em]">
                                    Legacy · Unencrypted
                                  </span>
                                )}
                              </div>
                              <div className="mt-0.5 truncate font-mono text-[12.5px] text-ink sm:text-[13px]">
                                {block.value}
                              </div>
                              {block.fileMeta && (
                                <div className="mt-0.5 font-mono text-[10px] text-ink-muted sm:text-[10.5px]">
                                  {block.fileMeta}
                                </div>
                              )}
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-1.5">
                            {isEncryptedFile ? (
                              <>
                                {canInlinePreview && (
                                  <button
                                    type="button"
                                    disabled={Boolean(busyAction)}
                                    onClick={() => void handleToggleEncryptedPreview(block)}
                                    className="inline-flex items-center gap-1 border border-rule bg-folio px-2 py-1 font-mono text-[10px] tracking-[0.06em] text-ink-secondary uppercase transition-colors hover:border-ink hover:text-ink disabled:opacity-55 sm:px-2.5 sm:text-[10.5px]"
                                  >
                                    {decryptedUrl ? (
                                      <>
                                        <EyeOff className="h-3 w-3" strokeWidth={1.6} />
                                        <span>Hide</span>
                                      </>
                                    ) : (
                                      <>
                                        <Eye className="h-3 w-3" strokeWidth={1.6} />
                                        <span>
                                          {busyAction === 'preview' ? 'Decrypting...' : 'Preview'}
                                        </span>
                                      </>
                                    )}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  disabled={Boolean(busyAction)}
                                  onClick={() => void handleDownloadEncryptedFile(block)}
                                  className="inline-flex items-center gap-1 border border-rule-strong bg-folio px-2 py-1 font-mono text-[10px] tracking-[0.06em] text-ink uppercase transition-colors hover:border-ink disabled:opacity-55 sm:px-2.5 sm:text-[10.5px]"
                                >
                                  <Download className="h-3 w-3" strokeWidth={1.6} />
                                  <span>
                                    {busyAction === 'download' ? 'Decrypting...' : 'Download'}
                                  </span>
                                </button>
                              </>
                            ) : (
                              <>
                                {safeFileUrl && (
                                  <a
                                    href={safeFileUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="inline-flex items-center gap-1 border border-rule bg-folio px-2 py-1 font-mono text-[10px] tracking-[0.06em] text-ink-secondary uppercase transition-colors hover:border-ink hover:text-ink sm:text-[10.5px]"
                                  >
                                    Open
                                    <ExternalLink className="h-3 w-3" strokeWidth={1.6} />
                                  </a>
                                )}
                                <CopyButton value={safeFileUrl ?? block.value} />
                              </>
                            )}
                            <button
                              type="button"
                              aria-label={`Options for ${block.value}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                const rect = e.currentTarget.getBoundingClientRect();
                                openBlockContextMenu(block, rect.right, rect.bottom);
                              }}
                              className="p-1 text-ink-muted hover:text-ink sm:hidden"
                            >
                              <MoreVertical className="h-3.5 w-3.5" strokeWidth={1.7} />
                            </button>
                          </div>
                        </div>

                        {isEncryptedFile && decryptedUrl && mediaKind === 'audio' && (
                          <div className="border-t border-rule bg-folio/70 px-4 py-2.5">
                            <audio src={decryptedUrl} controls className="w-full" />
                          </div>
                        )}

                        {!isEncryptedFile && mediaKind === 'audio' && safeFileUrl && (
                          <div className="border-t border-rule bg-folio/70 px-4 py-2.5">
                            <audio src={safeFileUrl} controls preload="metadata" className="w-full" />
                          </div>
                        )}

                        {blockError && (
                          <div
                            role="alert"
                            className="border-t border-sienna/35 bg-sienna-soft/60 px-4 py-2 text-[12px] text-sienna"
                          >
                            {blockError}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="border border-dashed border-rule-strong bg-drawer/30 px-4 py-6 text-center sm:px-6 sm:py-10">
                  <p className="text-[12.5px] text-ink-muted sm:text-[13.5px]">
                    Blank item — add any field, hidden secret, text, or file below.
                  </p>
                </div>
              )}

              {/* Active Cloudinary Upload Progress */}
              {uploadStatus && (
                <div className="border border-rule-strong bg-drawer/75 px-4 py-3">
                  <div className="flex items-center justify-between gap-3 font-mono text-[11px]">
                    <span className="truncate text-ink">
                      {uploadStatus.total > 1
                        ? `Uploading (${uploadStatus.index}/${uploadStatus.total}): ${uploadStatus.fileName}`
                        : `Uploading: ${uploadStatus.fileName}`}
                    </span>
                    <span className="shrink-0 text-sienna tabular-nums">
                      {uploadStatus.percent}%
                    </span>
                  </div>
                  <div className="mt-2 h-[2px] w-full overflow-hidden bg-rule">
                    <div
                      className="h-full bg-sienna transition-[width] duration-150"
                      style={{ width: `${Math.max(4, uploadStatus.percent)}%` }}
                    />
                  </div>
                </div>
              )}

              {/* Hidden Local File Input */}
              <input
                ref={fileInputRef}
                type="file"
                multiple
                onChange={handleAttachFile}
                className="hidden"
              />

              {/* Clean Add Bar */}
              {blocksReady &&
                (!composerKind ? (
                <div className="grid grid-cols-2 gap-1.5 border-t border-rule pt-3.5 sm:flex sm:flex-wrap sm:items-center sm:gap-2 sm:pt-5">
                  <button
                    type="button"
                    onClick={() => openComposer('field', false)}
                    className="inline-flex h-8.5 items-center justify-center gap-1.5 border border-rule-strong bg-drawer px-2.5 font-mono text-[10px] tracking-[0.08em] text-ink uppercase transition-colors hover:border-ink hover:bg-drawer-hover sm:h-auto sm:px-3 sm:py-1.5 sm:text-[10.5px]"
                  >
                    <Plus className="h-3.5 w-3.5" strokeWidth={1.75} />
                    Field
                  </button>
                  <button
                    type="button"
                    onClick={() => openComposer('field', true)}
                    className="inline-flex h-8.5 items-center justify-center gap-1.5 border border-rule-strong bg-drawer px-2.5 font-mono text-[10px] tracking-[0.08em] text-ink uppercase transition-colors hover:border-ink hover:bg-drawer-hover sm:h-auto sm:px-3 sm:py-1.5 sm:text-[10.5px]"
                  >
                    <Plus className="h-3.5 w-3.5" strokeWidth={1.75} />
                    Secret
                  </button>
                  <button
                    type="button"
                    onClick={() => openComposer('text', false)}
                    className="inline-flex h-8.5 items-center justify-center gap-1.5 border border-rule-strong bg-drawer px-2.5 font-mono text-[10px] tracking-[0.08em] text-ink uppercase transition-colors hover:border-ink hover:bg-drawer-hover sm:h-auto sm:px-3 sm:py-1.5 sm:text-[10.5px]"
                  >
                    <Plus className="h-3.5 w-3.5" strokeWidth={1.75} />
                    Text
                  </button>
                  <button
                    type="button"
                    disabled={isUploading}
                    onClick={() => fileInputRef.current?.click()}
                    className="inline-flex h-8.5 items-center justify-center gap-1.5 border border-rule-strong bg-drawer px-2.5 font-mono text-[10px] tracking-[0.08em] text-ink uppercase transition-colors hover:border-ink hover:bg-drawer-hover disabled:opacity-60 sm:h-auto sm:px-3 sm:py-1.5 sm:text-[10.5px]"
                  >
                    <Paperclip className="h-3.5 w-3.5" strokeWidth={1.7} />
                    {isUploading && uploadStatus
                      ? `Uploading ${uploadStatus.percent}%`
                      : 'Attach File'}
                  </button>
                </div>
              ) : (
                <form
                  onSubmit={handleAddBlock}
                  onContextMenu={(e) => e.stopPropagation()}
                  className="space-y-2.5 border border-rule-strong bg-drawer/75 p-3 sm:space-y-3 sm:p-4"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[10px] font-medium tracking-[0.14em] text-sienna uppercase">
                      {composerKind === 'field'
                        ? composerSecret
                          ? 'New Secret'
                          : 'New Field'
                        : composerSecret
                          ? 'New Hidden Text'
                          : 'New Text'}
                    </span>
                    <div className="flex items-center gap-3">
                      {composerKind === 'field' && composerSecret && (
                        <button
                          type="button"
                          onClick={handleGenerateSecretValue}
                          className="inline-flex items-center gap-1 font-mono text-[10px] tracking-[0.06em] text-sienna uppercase underline decoration-sienna/45 underline-offset-4 hover:decoration-sienna"
                        >
                          <RefreshCw className="h-3 w-3" strokeWidth={1.7} />
                          <span>Generate</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={closeComposer}
                        className="font-mono text-[10px] text-ink-muted uppercase hover:text-ink"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>

                  {composerKind === 'field' ? (
                    <>
                      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[200px_minmax(0,1fr)]">
                        <input
                          type="text"
                          required
                          autoFocus
                          value={draftLabel}
                          onChange={(e) => setDraftLabel(e.target.value)}
                          placeholder="Label"
                          className="h-9.5 w-full min-w-0 rounded-[2px] border border-rule bg-folio px-3 text-[13px] text-ink placeholder:text-ink-muted focus:border-ink focus:outline-none"
                        />
                        <div className="relative min-w-0">
                          <input
                            type={composerSecret && !composerRevealSecret ? 'password' : 'text'}
                            required
                            value={draftValue}
                            onChange={(e) => setDraftValue(e.target.value)}
                            placeholder="Value"
                            className={`h-9.5 w-full rounded-[2px] border border-rule bg-folio pl-3 font-mono text-[12.5px] text-ink placeholder:font-sans placeholder:text-ink-muted focus:border-ink focus:outline-none ${
                              composerSecret ? 'pr-9' : 'pr-3'
                            }`}
                          />
                          {composerSecret && (
                            <button
                              type="button"
                              onClick={() => setComposerRevealSecret((v) => !v)}
                              aria-label={composerRevealSecret ? 'Hide value' : 'Show value'}
                              className="absolute top-1/2 right-2 -translate-y-1/2 p-1 text-ink-muted hover:text-ink"
                            >
                              {composerRevealSecret ? (
                                <EyeOff className="h-3.5 w-3.5" strokeWidth={1.6} />
                              ) : (
                                <Eye className="h-3.5 w-3.5" strokeWidth={1.6} />
                              )}
                            </button>
                          )}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                        <label className="inline-flex items-center gap-2 text-[12px] text-ink-secondary">
                          <input
                            type="checkbox"
                            checked={composerSecret}
                            onChange={(e) => setComposerSecret(e.target.checked)}
                            className="h-3.5 w-3.5 accent-ink"
                          />
                          Hide value
                        </label>

                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={closeComposer}
                            className="border border-rule bg-folio px-3 py-1.5 font-mono text-[10.5px] uppercase text-ink-secondary hover:border-ink"
                          >
                            Cancel
                          </button>
                          <button
                            type="submit"
                            className="rounded-[2px] bg-ink px-3.5 py-1.5 font-mono text-[10.5px] uppercase text-folio hover:bg-[#2E2B26]"
                          >
                            Add
                          </button>
                        </div>
                      </div>
                    </>
                  ) : (
                    <>
                      <input
                        type="text"
                        value={draftLabel}
                        onChange={(e) => setDraftLabel(e.target.value)}
                        placeholder="Label (optional)"
                        className="h-9.5 w-full rounded-[2px] border border-rule bg-folio px-3 text-[13px] text-ink placeholder:text-ink-muted focus:border-ink focus:outline-none"
                      />
                      <textarea
                        rows={4}
                        required
                        autoFocus
                        value={draftValue}
                        onChange={(e) => setDraftValue(e.target.value)}
                        placeholder={composerSecret ? 'Paste .env, key, or hidden notes...' : 'Write anything...'}
                        className={`w-full rounded-[2px] border border-rule bg-folio px-3 py-2.5 leading-relaxed text-ink placeholder:font-sans placeholder:text-ink-muted focus:border-ink focus:outline-none ${
                          composerSecret ? 'font-mono text-[12.5px]' : 'text-[13.5px]'
                        }`}
                      />
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                        <label className="inline-flex items-center gap-2 text-[12px] text-ink-secondary">
                          <input
                            type="checkbox"
                            checked={composerSecret}
                            onChange={(e) => setComposerSecret(e.target.checked)}
                            className="h-3.5 w-3.5 accent-ink"
                          />
                          Hide value
                        </label>

                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={closeComposer}
                            className="border border-rule bg-folio px-3 py-1.5 font-mono text-[10.5px] uppercase text-ink-secondary hover:border-ink"
                          >
                            Cancel
                          </button>
                          <button
                            type="submit"
                            className="rounded-[2px] bg-ink px-3.5 py-1.5 font-mono text-[10.5px] uppercase text-folio hover:bg-[#2E2B26]"
                          >
                            Add
                          </button>
                        </div>
                      </div>
                    </>
                  )}
                </form>
              ))}
            </div>
          </div>

          {/* Quiet Archival Sheet Footer */}
          <div className="flex items-center justify-between border-t border-rule bg-drawer/45 px-3 py-1.5 font-mono text-[9.5px] text-ink-muted sm:px-6 sm:py-2 sm:text-[10px]">
            <span>
              <span className="sm:hidden">Tap ⋮ or hold an entry for options</span>
              <span className="hidden sm:inline">Right-click any entry or the sheet for options</span>
            </span>
            <span className="tabular-nums">
              {displayedEntryCount} {displayedEntryCount === 1 ? 'entry' : 'entries'}
            </span>
          </div>
        </div>
      </div>

      <ContextMenu menu={contextMenu} onClose={() => setContextMenu(null)} />
    </main>
  );
}
