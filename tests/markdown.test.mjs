import test from "node:test";
import assert from "node:assert/strict";
import { groupMentions, renderMarkdown } from "../src/ui/markdown.mjs";

test("chat paragraphs, heading levels, emphasis, lists and quotations", () => {
  const html = renderMarkdown("# 一\n## 二\n### 三\n**重点**、*斜体*、~~旧稿~~、`inline`\n第二行\n\n> **引用**\n> 内容\n\n- 甲\n- 乙\n3. 丙\n4. 丁");
  assert.equal(html, "<h1>一</h1><h2>二</h2><h3>三</h3><p><strong>重点</strong>、<em>斜体</em>、<del>旧稿</del>、<code>inline</code><br>第二行</p><blockquote><p><strong>引用</strong><br>内容</p></blockquote><ul><li>甲</li><li>乙</li></ul><ol start=\"3\"><li>丙</li><li>丁</li></ol>");
  assert.equal(renderMarkdown("**还没结束"), "<p>**还没结束</p>");
});

test("fences keep indentation, HTML and Markdown literal, including incomplete streams", () => {
  const source = "````js\r\n\tconst x = '<b>';\r\n    **raw**\r\n```\r\n````\r\n末尾";
  assert.equal(renderMarkdown(source), "<pre><code>\tconst x = &#39;&lt;b&gt;&#39;;\n    **raw**\n```</code></pre><p>末尾</p>");
  assert.equal(renderMarkdown("```js\n  后续"), "<pre><code>  后续</code></pre>");
  assert.equal(renderMarkdown("``片段 ` 字面量``"), "<p><code>片段 ` 字面量</code></p>");
});

test("tables require a matching delimiter row and support inline cells and escaped pipes", () => {
  const html = renderMarkdown("| 渠道 | 状态 |\n| :--- | ---: |\n| A\\|B | **完成** |\n\n正文");
  assert.equal(html, '<div class="md-table"><table><thead><tr><th>渠道</th><th>状态</th></tr></thead><tbody><tr><td>A|B</td><td><strong>完成</strong></td></tr></tbody></table></div><p>正文</p>');
  assert.doesNotMatch(renderMarkdown("甲 | 乙\n|---|\n正文"), /<table>/);
});

test("only fully qualified HTTP(S) destinations generate anchors, with isolated new tabs", () => {
  assert.equal(renderMarkdown("[**来源**](https://example.org/a_(b)?x=1&y=2)"),
    '<p><a href="https://example.org/a_(b)?x=1&amp;y=2" target="_blank" rel="noopener noreferrer"><strong>来源</strong></a></p>');
  assert.match(renderMarkdown("[源](HTTP://example.org)"), /href="http:\/\/example.org\/"/);
  for (const url of ["javascript:void(0)", "data:text/plain,no", "//example.org", "/local", "#local", "file:///tmp", "https:\\\\example.org", "https://", "java&#x73;cript:test", "https://a\"injected", "https://a\nb"])
    assert.doesNotMatch(renderMarkdown("[文字](" + url + ")"), /<a\b/, url);
});

test("HTML, entities and image syntax in untrusted output never become active elements", () => {
  const html = renderMarkdown('# <svg hidden>\n\n> <b title="q"> &lt;x&gt;\n\n| x |\n|---|\n| <iframe> |\n\n![图片](https://example.org/img.png)\n[<i>](https://example.org)');
  assert.doesNotMatch(html, /<(?:svg|iframe|img|i|b)\b/);
  for (const text of ["&lt;svg hidden&gt;", "&lt;b title=&quot;q&quot;&gt;", "&amp;lt;x&amp;gt;", "&lt;iframe&gt;", "&lt;i&gt;"])
    assert.ok(html.includes(text), text);
});

test("only actual group aliases and @所有人 receive pills outside code and URLs", () => {
  const mentions = groupMentions([{ handle: "sam", display_name: "Sam Lee" }, { handle: "审阅", display_name: "小李(二)" }]);
  const input = "请 **@所有人**、@Sam Lee、@小李(二) 和 @审阅 查看。\nname@sam.com @sam-long `@sam` [出处](https://example.org/@sam)";
  const html = renderMarkdown(input, mentions);
  assert.deepEqual([...html.matchAll(/<span class="mention">([^<]*)<\/span>/g)].map(m => m[1]),
    ["@所有人", "@Sam Lee", "@小李(二)", "@审阅"]);
  assert.match(html, /<code>@sam<\/code>/);
  assert.doesNotMatch(renderMarkdown(input), /class="mention"/);
  assert.equal(renderMarkdown("@<b>", groupMentions([{handle:"<b>"}])), '<p><span class="mention">@&lt;b&gt;</span></p>');
});
test("group display excludes broadcasts from agent addressing and masks multiline and tilde-fenced code",()=>{
  const team=[{handle:"review",display_name:"复核"}];
  const input=["@all @review","`first","@review`","~~~js","@all @review","~~~"].join("\n");
  const human=renderMarkdown(input,groupMentions(team));
  const agent=renderMarkdown(input,groupMentions(team,false));
  assert.equal([...human.matchAll(/class="mention"/g)].length,2);
  assert.equal([...agent.matchAll(/class="mention"/g)].length,1);
  assert.match(agent,/<pre><code>@all @review<\/code><\/pre>/);
});
