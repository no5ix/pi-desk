"use client";

/**
 * The composer's attachment surface, shared by every box that takes a prompt:
 * the conversation's composer card, the composer a prompt's row opens with
 * "Edit from here", and the Scheduled task editor's prompt box.
 *
 * Three pieces, all of them the composer's own:
 *  - `useComposerImageAttachments` — the picked/pasted image pipeline (compress,
 *    cap, preview URL, remove, clear). The composer's `+`/paste path and the
 *    Scheduled prompt box run through it, so an image lands the same way in both.
 *  - `AttachmentFileInput` — the hidden `<input type="file">` the `+` opens.
 *  - `AttachedImageStrip` / `AttachedFileChips` — the previews that sit **above**
 *    the text box, with their remove buttons.
 *
 * Appearance lives in `app/native-theme.css` (`.composer-attachments*`), never here.
 */

import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type ChangeEvent, type MutableRefObject, type RefObject } from "react";
import { MAX_ATTACHED_IMAGES } from "@/lib/image-attachments";
import { compressImageFile, pickImageFiles } from "@/lib/image-compress";
import {
  extractDocxText,
  formatAttachmentSize,
  readChatTextAttachments,
  type ChatAttachmentRejection,
  type ChatTextAttachment,
} from "@/lib/chat-attachments";
import { ImagePreview } from "./ImagePreview";
import { useI18n } from "@/hooks/useI18n";

/** One attached image: base64 for the wire, a URL for the preview. */
export interface AttachedImage {
  data: string;
  mimeType: string;
  previewUrl: string;
}

export function revokeImagePreview(image: AttachedImage): void {
  if (image.previewUrl.startsWith("blob:")) {
    URL.revokeObjectURL(image.previewUrl);
  }
}

/** Base64 drafts (the draft store, a scheduled task) as previewable attachments. */
export function base64ImagesToAttachedImages(
  images: readonly { data: string; mimeType: string }[] | undefined,
): AttachedImage[] {
  return (images ?? []).map((image) => ({
    data: image.data,
    mimeType: image.mimeType,
    previewUrl: `data:${image.mimeType};base64,${image.data}`,
  }));
}

export function attachedImagesToBase64(images: readonly AttachedImage[]): { data: string; mimeType: string }[] {
  return images.map(({ data, mimeType }) => ({ data, mimeType }));
}

export interface ComposerImageAttachments {
  images: AttachedImage[];
  imagesRef: MutableRefObject<AttachedImage[]>;
  fileInputRef: RefObject<HTMLInputElement | null>;
  /** Files from the picker, a drop, or a paste: compressed, capped, previewed. */
  processFiles: (files: readonly File[]) => Promise<void>;
  appendImages: (images: AttachedImage[]) => void;
  removeImage: (index: number) => void;
  clearImages: () => void;
  openPicker: () => void;
  /** A paste whose clipboard carries images. Returns true when it consumed the event. */
  takePastedImages: (event: ClipboardEvent<HTMLTextAreaElement>) => boolean;
  /** The image count the box holds, including the reads still in flight. */
  pendingCount: () => number;
}

export interface ComposerImageAttachmentsOptions {
  maxImages?: number;
  /** A read that answered after the box moved on (a draft was cleared, a chat switched). */
  isStale?: () => boolean;
  /** The box edited its own attachments: a late restore of the stored draft must not come back. */
  onTouch?: () => void;
  /** Stop previews leaking when this box goes away (the composer card revokes its own). */
  revokeOnUnmount?: boolean;
  /** Images the box starts with (an edited task's own attachments). Read once, at mount. */
  initialImages?: readonly { data: string; mimeType: string }[];
}

export function useComposerImageAttachments(
  options: ComposerImageAttachmentsOptions = {},
): ComposerImageAttachments {
  const { maxImages = MAX_ATTACHED_IMAGES, isStale, onTouch, revokeOnUnmount = true, initialImages } = options;
  const [images, setImages] = useState<AttachedImage[]>(() => base64ImagesToAttachedImages(initialImages));
  const imagesRef = useRef(images);
  imagesRef.current = images;
  const pendingCountRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);

  const appendImages = useCallback((incoming: AttachedImage[]) => {
    onTouch?.();
    setImages((current) => {
      const accepted = incoming.slice(0, Math.max(0, maxImages - current.length));
      incoming.slice(accepted.length).forEach(revokeImagePreview);
      const next = [...current, ...accepted];
      imagesRef.current = next;
      return next;
    });
  }, [maxImages, onTouch]);

  const processFiles = useCallback(async (files: readonly File[]) => {
    const remaining = Math.max(0, maxImages - imagesRef.current.length - pendingCountRef.current);
    const imageFiles = pickImageFiles(files, remaining);
    if (!imageFiles.length) return;
    const staleAtStart = isStale;
    pendingCountRef.current += imageFiles.length;
    try {
      const read = await Promise.all(imageFiles.map(async (file) => ({
        ...await compressImageFile(file),
        previewUrl: URL.createObjectURL(file),
      })));
      const stale = (staleAtStart?.() ?? false) || !mountedRef.current;
      if (stale) read.forEach(revokeImagePreview);
      else appendImages(read);
    } finally {
      pendingCountRef.current -= imageFiles.length;
    }
  }, [appendImages, isStale, maxImages]);

  const removeImage = useCallback((index: number) => {
    onTouch?.();
    setImages((current) => {
      const next = [...current];
      const [removed] = next.splice(index, 1);
      if (removed) revokeImagePreview(removed);
      imagesRef.current = next;
      return next;
    });
  }, [onTouch]);

  const clearImages = useCallback(() => {
    onTouch?.();
    imagesRef.current = [];
    setImages((current) => {
      current.forEach(revokeImagePreview);
      return [];
    });
  }, [onTouch]);

  const takePastedImages = useCallback((event: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(event.clipboardData?.items ?? []);
    const imageItems = items.filter((item) => item.type.startsWith("image/"));
    if (!imageItems.length) return false;
    event.preventDefault();
    void processFiles(imageItems.map((item) => item.getAsFile()).filter((file): file is File => file !== null));
    return true;
  }, [processFiles]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (!revokeOnUnmount) return;
      // A box that goes away takes its object URLs with it; a page that keeps
      // swapping prompt boxes (the editing row) would otherwise pile them up.
      imagesRef.current.forEach(revokeImagePreview);
      imagesRef.current = [];
    };
  }, [revokeOnUnmount]);

  return {
    images,
    imagesRef,
    fileInputRef,
    processFiles,
    appendImages,
    removeImage,
    clearImages,
    openPicker: () => fileInputRef.current?.click(),
    takePastedImages,
    pendingCount: () => pendingCountRef.current,
  };
}

/** The hidden picker the `+` opens. One per box, so the files land in that box. */
export function AttachmentFileInput({
  inputRef,
  onFiles,
  imagesOnly = false,
}: {
  inputRef: RefObject<HTMLInputElement | null>;
  onFiles: (files: File[]) => void;
  imagesOnly?: boolean;
}) {
  return (
    <input
      ref={inputRef}
      type="file"
      accept={imagesOnly ? "image/*" : undefined}
      multiple
      className="composer-attachment-input"
      onChange={(event: ChangeEvent<HTMLInputElement>) => {
        const files = Array.from(event.target.files ?? []);
        if (files.length) onFiles(files);
        // Cleared so picking the same file twice opens the picker again.
        event.target.value = "";
      }}
    />
  );
}

/**
 * The images above the text box, each with its own remove button.
 *
 * `onRemove` is what makes them editable: a box that takes images (the composer, the
 * Scheduled editor) passes it and every preview wears its ×. A box that only **reads**
 * them — a scheduled task's detail, where the prompt and its pictures were written
 * elsewhere — passes nothing, and the previews stay clickable (the gallery opens) with no
 * control that could delete a stored task's attachment.
 */
export function AttachedImageStrip({
  images,
  onRemove,
  className,
}: {
  images: readonly AttachedImage[];
  onRemove?: (index: number) => void;
  className?: string;
}) {
  const { t } = useI18n();
  if (!images.length) return null;
  return (
    <div className={className ? `composer-attachments ${className}` : "composer-attachments"} data-image-gallery>
      {images.map((image, index) => (
        <div key={`${image.previewUrl}-${index}`} className="composer-attachment-image">
          <ImagePreview key={image.previewUrl} src={image.previewUrl}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={image.previewUrl} alt="" className="composer-attachment-thumb" />
          </ImagePreview>
          {onRemove && (
            <button
              type="button"
              className="composer-attachment-remove"
              onClick={() => onRemove(index)}
              aria-label={t("chat.removeImage")}
              title={t("chat.removeImage")}
            >
              <svg width="8" height="8" viewBox="0 0 8 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
                <line x1="1" y1="1" x2="7" y2="7" /><line x1="7" y1="1" x2="1" y2="7" />
              </svg>
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

/**
 * The text files above the text box. `onUseAsText` (restore the file into the text)
 * is the composer's own gesture; a box without it (the Scheduled prompt box) keeps
 * the name, the size, the preview and the remove button.
 */
export function AttachedFileChips({
  files,
  onRemove,
  onUseAsText,
  previewFileId,
  onTogglePreview,
  className,
}: {
  files: readonly ChatTextAttachment[];
  onRemove: (id: string) => void;
  onUseAsText?: (file: ChatTextAttachment) => void;
  previewFileId?: string | null;
  onTogglePreview?: (id: string | null) => void;
  className?: string;
}) {
  const { t } = useI18n();
  if (!files.length) return null;
  const openId = previewFileId ?? null;
  return (
    <>
      <div className={className ? `composer-file-chips ${className}` : "composer-file-chips"}>
        {files.map((file) => (
          <span key={file.id} className="composer-file-chip" title={`${file.name} · ${formatAttachmentSize(file.size)}`}>
            {onTogglePreview ? (
              <button
                type="button"
                className="composer-file-chip-name composer-file-action"
                onClick={() => onTogglePreview(openId === file.id ? null : file.id)}
                aria-expanded={openId === file.id}
              >
                {file.name}
              </button>
            ) : (
              <span className="composer-file-chip-name">{file.name}</span>
            )}
            <span className="composer-file-chip-size">{formatAttachmentSize(file.size)}</span>
            {onUseAsText && (
              <button type="button" className="composer-file-action composer-file-as-text" onClick={() => onUseAsText(file)}>
                {t("chat.attachmentAsText")}
              </button>
            )}
            <button
              type="button"
              className="composer-file-chip-remove"
              onClick={() => onRemove(file.id)}
              aria-label={t("chat.removeAttachment", { name: file.name })}
            >
              <svg width="8" height="8" viewBox="0 0 8 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
                <line x1="1" y1="1" x2="7" y2="7" /><line x1="7" y1="1" x2="1" y2="7" />
              </svg>
            </button>
          </span>
        ))}
      </div>
      {files.filter((file) => file.id === openId).map((file) => (
        <pre key={`${file.id}-preview`} className="message-attached-file-body composer-file-preview" aria-label={file.name}>{file.text}</pre>
      ))}
    </>
  );
}

export interface ComposerTextAttachments {
  files: ChatTextAttachment[];
  filesRef: MutableRefObject<ChatTextAttachment[]>;
  /** Read picked files within the composer's limits. Returns what it refused. */
  addFiles: (files: readonly File[]) => Promise<ChatAttachmentRejection[]>;
  removeFile: (id: string) => void;
  clearFiles: () => void;
}

/** The text-file half of the same attachment pair, for a box with no draft store. */
export function useComposerTextAttachments(
  options: { initialFiles?: readonly ChatTextAttachment[] } = {},
): ComposerTextAttachments {
  const [files, setFiles] = useState<ChatTextAttachment[]>(() => Array.from(options.initialFiles ?? []));
  const filesRef = useRef(files);
  filesRef.current = files;

  const addFiles = useCallback(async (incoming: readonly File[]) => {
    const { accepted, rejected } = await readChatTextAttachments(incoming, filesRef.current, extractDocxText);
    if (accepted.length) {
      const next = [...filesRef.current, ...accepted];
      filesRef.current = next;
      setFiles(next);
    }
    return rejected;
  }, []);

  const removeFile = useCallback((id: string) => {
    const next = filesRef.current.filter((file) => file.id !== id);
    filesRef.current = next;
    setFiles(next);
  }, []);

  const clearFiles = useCallback(() => {
    filesRef.current = [];
    setFiles([]);
  }, []);

  return { files, filesRef, addFiles, removeFile, clearFiles };
}
