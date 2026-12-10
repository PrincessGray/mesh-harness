import {escapeHtml as esc} from "./markdown.mjs";

export function noteHtml(note) {
  return note ? '<span class="collaboration-note" dir="auto">' + esc(note) + '</span>' : "";
}

export function sizeLabel(size) {
  if (size < 1024) return size + " B";
  if (size < 1024 * 1024) return (size / 1024).toFixed(1) + " KB";
  return (size / (1024 * 1024)).toFixed(1) + " MB";
}

const blobHash = /^[a-f0-9]{64}$/;
export function attachmentLabels(files, seq) {
  return (files || []).map((file,index) => {
    const label = file.rel_path || file.name || "附件";
    const content = '<span>' + esc(label) + '</span><small>' + esc(sizeLabel(file.size)) + '</small>';
    if (Number.isSafeInteger(seq) && (typeof file.content_base64 === "string" || blobHash.test(file.sha256))) {
      return '<button type="button" class="file-chip" data-file-seq="'+seq+'" data-file-index="'+index+
        '" title="下载附件" aria-label="下载 '+esc(label)+'">'+content+'</button>';
    }
    return '<span class="file-chip">'+content+'</span>';
  }).join("");
}

export async function downloadAttachment(file, channelId, token) {
  let blob;
  if (typeof file.content_base64 === "string") {
    if (file.content_base64.length > Math.ceil(20 * 1024 * 1024 / 3) * 4) throw Error("附件超过 20 MB");
    blob = new Blob([Uint8Array.from(atob(file.content_base64), c=>c.charCodeAt(0))]);
  } else {
    if (!blobHash.test(file.sha256)) throw Error("没有可下载的附件内容");
    const path = "/api/channels/"+encodeURIComponent(channelId)+"/files/"+file.sha256;
    const response = await fetch(path,{headers:token ? {Authorization:"Bearer "+token} : {},cache:"no-store"});
    if (!response.ok) throw Error((await response.json().catch(()=>({}))).error || "HTTP "+response.status);
    blob = await response.blob();
  }
  if (file.size != null && file.size !== blob.size) throw Error("附件大小与消息记录不符");
  if (file.sha256) {
    const digest = await crypto.subtle.digest("SHA-256",await blob.arrayBuffer());
    const hash = Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,"0")).join("");
    if (hash !== file.sha256) throw Error("附件完整性校验失败");
  }
  return blob;
}

// Keep click and keyboard submission on the same native form path.
export function bindComposer(form, readState) {
  const input = form.elements.namedItem("message");
  const submit = form.querySelector('[type="submit"]');
  const body = input.parentElement;
  const mirror = !globalThis.CSS?.supports("field-sizing", "content");
  const motion = globalThis.matchMedia?.("(prefers-reduced-motion: no-preference)");
  let lastHeight, growth;
  function sync() {
    const {hasFiles, blocked} = readState();
    submit.disabled = input.disabled || input.readOnly || !!blocked || (!input.value.trim() && !hasFiles);
    if (mirror) body.dataset.value = input.value;
    else if (motion?.matches && body.animate) {
      // Animate the wrapper so the textarea keeps its natural height and scroll position.
      const height = input.offsetHeight;
      if (lastHeight && height !== lastHeight) {
        const from = growth?.playState === "running" ? body.offsetHeight : lastHeight;
        growth?.cancel();
        growth = body.animate([{height:from+"px"}, {height:height+"px"}], {duration:120, easing:"ease-out"});
      }
      lastHeight = height;
    }
  }
  input.addEventListener("input", sync);
  input.addEventListener("keydown", event => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (!event.repeat && !submit.disabled) form.requestSubmit(submit);
  });
  sync();
  return sync;
}

export function attachFiles(form, input, tray, changed = () => {}) {
  let selected = [];
  function paint() {
    tray.innerHTML = selected.map((f,i) => '<span class="file-chip"><span>' + esc(f.name) +
      '</span><small>' + sizeLabel(f.size) + '</small><button type="button" data-index="'+i+
      '" aria-label="移除 '+esc(f.name)+'">×</button></span>').join("");
    changed();
  }
  function add(files) {
    const next = [...selected];
    for (const f of files) {
      if (next.some(x=>x.name===f.name && x.size===f.size && x.lastModified===f.lastModified)) continue;
      next.push(f);
    }
    if (next.reduce((sum,f)=>sum+f.size,0)>20*1024*1024) throw Error("每条消息的附件总计限 20 MB");
    selected = next; paint();
  }
  const error = form.parentElement.querySelector("[data-file-error]");
  function handle(files) { try {add(files);error.textContent="";} catch(e){error.textContent=e.message;} }
  input.onchange = () => {handle(input.files);input.value="";};
  tray.onclick = e => {
    const b=e.target.closest("[data-index]");
    if (b) {selected.splice(Number(b.dataset.index),1);paint();}
  };
  form.ondragover = e => {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();form.classList.add("file-over");
  };
  form.ondragleave = e => { if (!form.contains(e.relatedTarget)) form.classList.remove("file-over"); };
  form.ondrop = e => {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();form.classList.remove("file-over");handle(e.dataTransfer.files);
  };
  return {take(){const files=selected; selected=[];paint();return files;},get count(){return selected.length;},
    restore(files){handle(files);}};
}

export function encodeFiles(files) {
  return Promise.all(files.map(f=>new Promise((resolve,reject)=>{
    const reader = new FileReader();
    reader.onerror = () => reject(Error("无法读取附件："+f.name));
    reader.onload = () => resolve({name:f.name,size:f.size,content_base64:reader.result.split(",")[1]});
    reader.readAsDataURL(f);
  })));
}
