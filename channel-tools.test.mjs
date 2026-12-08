import test from "node:test";
import assert from "node:assert/strict";
import {attachmentLabels} from "./ui/channel-tools.mjs";
import {contactDirectory} from "./ui/connections.mjs";
import {prepareBrowserFiles,MAX_INLINE_BYTES} from "./cloud/attachments.mjs";

test("contact opens the newest visible active channel before pending or revoked connections",()=>{
  const items=[
    ["ch_future","pending","2026-04-04"],["ch_old","active","2026-01-01"],["ch_latest","active","2026-03-02"],["ch_closed","revoked","2026-05-01"]
  ].map(([channel_id,status,updated_at])=>({channel_id,status,updated_at,peer_account_id:"bob"}));
  assert.equal(contactDirectory(items,[])[0].selected.channel_id,"ch_latest");
  assert.equal(contactDirectory(items,[{channel_id:"ch_latest"}])[0].selected.channel_id,"ch_old");
});
test("attachment labels escape filenames, show byte counts and ignore base64 content",()=>{
  const html=attachmentLabels([{rel_path:"<draft>.md",size:2048,content_base64:"private"}]);
  assert.match(html,/&lt;draft&gt;\.md/);assert.match(html,/2.0 KB/);assert.doesNotMatch(html,/private/);
  assert.deepEqual(prepareBrowserFiles([{name:"empty.txt",size:0,content_base64:""}])[0].size,0);
  const tooBig="A".repeat(Math.ceil(MAX_INLINE_BYTES/3)*4+4);
  assert.throws(()=>prepareBrowserFiles([{name:"large",content_base64:tooBig}]),/20 MB/);
});
