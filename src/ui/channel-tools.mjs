import {escapeHtml as esc} from "./markdown.mjs";

export function noteHtml(note) {
  return note ? '<span class="collaboration-note" dir="auto">' + esc(note) + '</span>' : "";
}

export function sizeLabel(size) {
  if (size < 1024) return size + " B";
  if (size < 1024 * 1024) return (size / 1024).toFixed(1) + " KB";
  return (size / (1024 * 1024)).toFixed(1) + " MB";
}

export function attachmentLabels(files) {
  return (files || []).map(f => '<span class="file-chip"><span>' + esc(f.rel_path || f.name) +
    '</span><small>' + esc(sizeLabel(f.size)) + '</small></span>').join("");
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
