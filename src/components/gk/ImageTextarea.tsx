import { useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import { api } from "../../api";
import { refAsking, type GithubRemote } from "../../githubContext";
import { pushToast } from "../../toastBus";

// A Markdown text box that takes pasted or dropped images (issue #22). Each
// image is uploaded to the repository's chrono-attachments branch
// (server/src/github.ts) and its Markdown link takes the place of a
// placeholder at the cursor, so typing can go on while it uploads.

type Props = {
  repositoryPath: string;
  gh: GithubRemote;
  value: string;
  onChange: (value: string) => void;
  rows?: number;
  placeholder?: string;
  autoFocus?: boolean;
};

const readBase64 = (file: File) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
  reader.onerror = () => reject(reader.error ?? new Error("could not read the image"));
  reader.readAsDataURL(file);
});

export function ImageTextarea({ repositoryPath, gh, value, onChange, rows = 6, placeholder, autoFocus }: Props) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const latest = useRef(value);
  latest.current = value;
  const [uploading, setUploading] = useState(0);
  const [dragging, setDragging] = useState(false);

  const upload = async (files: File[]) => {
    const images = files.filter((file) => file.type.startsWith("image/"));
    if (!images.length) return false;
    const target = await refAsking(gh);
    if (!target) return true;
    const area = ref.current;
    let at = area ? area.selectionStart : latest.current.length;
    for (const [index, file] of images.entries()) {
      const name = file.name && file.name !== "image.png" ? file.name : `pasted-image-${index + 1}.png`;
      const placeholderText = `![Uploading ${name}…]()`;
      const before = latest.current.slice(0, at);
      const after = latest.current.slice(at);
      const glue = before && !before.endsWith("\n") ? "\n" : "";
      const inserted = `${glue}${placeholderText}\n`;
      onChange(`${before}${inserted}${after}`);
      latest.current = `${before}${inserted}${after}`;
      at += inserted.length;
      setUploading((count) => count + 1);
      try {
        const result = await api.ghAttach(repositoryPath, target, { name, type: file.type, base64: await readBase64(file) });
        const next = latest.current.includes(placeholderText) ? latest.current.replace(placeholderText, result.markdown) : `${latest.current}\n${result.markdown}`;
        latest.current = next;
        onChange(next);
      } catch (reason) {
        const next = latest.current.replace(`${placeholderText}\n`, "").replace(placeholderText, "");
        latest.current = next;
        onChange(next);
        pushToast(`${name}: ${String(reason).replace(/^Error: /, "")}`, "error", 9000);
      } finally {
        setUploading((count) => count - 1);
      }
    }
    return true;
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...event.clipboardData.items].filter((item) => item.kind === "file").map((item) => item.getAsFile()).filter((file): file is File => Boolean(file));
    if (files.some((file) => file.type.startsWith("image/"))) {
      event.preventDefault();
      void upload(files);
    }
  };
  const onDrop = (event: DragEvent<HTMLTextAreaElement>) => {
    setDragging(false);
    const files = [...event.dataTransfer.files];
    if (files.some((file) => file.type.startsWith("image/"))) {
      event.preventDefault();
      void upload(files);
    }
  };

  return (
    <div className={`gh-image-text${dragging ? " is-dragging" : ""}`}>
      <textarea ref={ref} className="tg-message" rows={rows} value={value} autoFocus={autoFocus} placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
        onPaste={onPaste}
        onDragOver={(event) => { if ([...event.dataTransfer.items].some((item) => item.kind === "file")) { event.preventDefault(); setDragging(true); } }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop} />
      <small className="gh-image-hint">
        {uploading ? `Uploading ${uploading} image${uploading === 1 ? "" : "s"}…` : "Paste or drop images; they are stored on the repository's chrono-attachments branch."}
        <label className="gk-link-button">Attach image…<input type="file" accept="image/png,image/jpeg,image/gif,image/webp,image/svg+xml" multiple hidden onChange={(event) => { const files = [...(event.target.files ?? [])]; event.target.value = ""; void upload(files); }} /></label>
      </small>
    </div>
  );
}
