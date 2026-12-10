import test from "node:test";
import assert from "node:assert/strict";
import {attachmentLabels, bindComposer, downloadAttachment} from "../src/ui/channel-tools.mjs";
import {contactDirectory, reconcileOutgoing} from "../src/ui/connections.mjs";
import {prepareBrowserFiles,MAX_INLINE_BYTES} from "../src/cloud/attachments.mjs";

test("contact opens the newest visible active channel before pending or revoked connections",()=>{
  const items=[
    ["ch_future","pending","2026-04-04"],["ch_old","active","2026-01-01"],["ch_latest","active","2026-03-02"],["ch_closed","revoked","2026-05-01"]
  ].map(([channel_id,status,updated_at])=>({channel_id,status,updated_at,peer_account_id:"bob"}));
  assert.equal(contactDirectory(items)[0].selected.channel_id,"ch_latest");
  assert.equal(contactDirectory([...items].reverse())[0].selected.channel_id,"ch_latest");
  assert.equal(contactDirectory(items,[{channel_id:"ch_latest"}])[0].selected.channel_id,"ch_old");
});
test("attachment labels escape filenames, show byte counts and ignore base64 content",()=>{
  const html=attachmentLabels([{rel_path:"<draft>.md",size:2048,content_base64:"private"}]);
  assert.match(html,/&lt;draft&gt;\.md/);assert.match(html,/2.0 KB/);assert.doesNotMatch(html,/private/);
  assert.deepEqual(prepareBrowserFiles([{name:"empty.txt",size:0,content_base64:""}])[0].size,0);
  const tooBig="A".repeat(Math.ceil(MAX_INLINE_BYTES/3)*4+4);
  assert.throws(()=>prepareBrowserFiles([{name:"large",content_base64:tooBig}]),/20 MB/);
});

test("stored attachments are downloadable by row without embedding payloads or tokens in markup",async()=>{
  const file={name:"note.txt",size:3,content_base64:"YWJj",
    sha256:"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"};
  const html=attachmentLabels([file],7);
  assert.match(html,/button[^>]+data-file-seq="7" data-file-index="0"/);
  assert.doesNotMatch(html,/YWJj|ba7816bf/);
  assert.doesNotMatch(attachmentLabels([{name:"draft",size:3}],7),/<button/);
  assert.equal(await (await downloadAttachment(file,"ch_test")).text(),"abc");
  await assert.rejects(downloadAttachment({...file,size:2},"ch_test"),/大小/);
  await assert.rejects(downloadAttachment({...file,sha256:"0".repeat(64)},"ch_test"),/完整性/);
});

test("a human draft is acknowledged only by the human's message in a mixed channel",()=>{
  for (const kind of ["direct","contact"]) {
    const pending=[{text:"收到",after:4}];
    const row={seq:5,sender_id:"alice",sender_type:"agent",body:"收到"};
    reconcileOutgoing(pending,[row],kind,"alice");
    assert.equal(pending[0].echo,undefined);
    reconcileOutgoing(pending,[row,{...row,seq:6,sender_type:"human"}],kind,"alice");
    assert.equal(pending[0].echo,6);
  }
});

function composerFixture() {
  const listeners = {}, submit = {}, state = {hasFiles:false, blocked:false};
  const input = {value:"", parentElement:{dataset:{}}, addEventListener(type, fn) { listeners[type] = fn; }};
  let submissions = 0;
  const sync = bindComposer({
    elements:{namedItem:() => input},
    querySelector:() => submit,
    requestSubmit(button) { assert.equal(button, submit); submissions++; },
  }, () => state);
  return {state, input, submit, sync, submissions:() => submissions,
    key(options = {}) {
      let prevented = false;
      listeners.keydown({key:"Enter", ...options, preventDefault() { prevented = true; }});
      return prevented;
    },
  };
}

test("Enter submits once; IME confirmation and Shift+Enter stay in the textarea", () => {
  const c = composerFixture();
  c.input.value = "第一行\n第二行";
  c.sync();
  for (const key of [{isComposing:true}, {keyCode:229}, {shiftKey:true}, {key:"a"}])
    assert.equal(c.key(key), false);
  assert.equal(c.submissions(), 0);
  assert.equal(c.key(), true);
  c.key({repeat:true});
  assert.equal(c.submissions(), 1);
});

test("empty drafts, files, editing and delivery locks all share one submit state", () => {
  const c = composerFixture();
  assert.equal(c.submit.disabled, true);
  c.input.value = "  \n";
  c.sync();
  c.key();
  assert.equal(c.submissions(), 0);
  c.state.hasFiles = true;
  c.sync();
  assert.equal(c.submit.disabled, false);
  c.state.hasFiles = false;
  c.sync();
  assert.equal(c.submit.disabled, true);
  c.input.value = "保留的草稿";
  for (const [target,key] of [[c.input,"disabled"],[c.input,"readOnly"],[c.state,"blocked"]]) {
    target[key] = true;
    c.sync();
    c.key();
    assert.equal(c.submit.disabled, true);
    target[key] = false;
    c.sync();
    assert.equal(c.submit.disabled, false);
  }
  assert.equal(c.submissions(), 0);
});
