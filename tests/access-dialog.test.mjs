import test from "node:test";
import assert from "node:assert/strict";
import {grantRequest,remoteCreateRequest} from "../src/ui/access-dialog.mjs";

test("full access requires an explicit acknowledgment and the exact account, without normalization", () => {
  for (const value of [false, undefined, "true", 1]) {
    assert.equal(grantRequest("bob",value,"bob","86400"),null);
  }
  for (const text of ["", "bob ", " bob", "Bob", "@bob", "bob\u200b", "alice"]) {
    assert.equal(grantRequest("bob",true,text,"86400"),null);
  }
  assert.equal(grantRequest("",true,"","86400"),null);
});

test("only offered durations can create a grant, with no accidental fallback to a permanent grant", () => {
  for (const ttl_sec of [3600,86400,604800,null]) {
    assert.deepEqual(grantRequest("bob",true,"bob",String(ttl_sec)),{confirm:true,ttl_sec});
  }
  for (const value of [null,undefined,"","forever","0","-1","3600 ","3601"]) {
    assert.equal(grantRequest("bob",true,"bob",value),null);
  }
});

test("remote creation needs a supported native host and nonblank text, retaining formatting", () => {
  const message = "  inspect\n    this";
  for (const harness of ["codex","antigravity","deepseek","doubao"]) {
    assert.deepEqual(remoteCreateRequest(harness,message),{harness,message});
  }
  for (const unsupported of ["workbuddy","__proto__",""]) {
    assert.equal(remoteCreateRequest(unsupported,message),null);
  }
  for (const invalid of ["", " \n ", null]) assert.equal(remoteCreateRequest("codex",invalid),null);
});
