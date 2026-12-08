// The same workspace page edits new-room drafts and manages existing rooms.
export async function openGroupEditor(room, ui) {
  const {
    $,
    esc,
    icon,
    api,
    directory,
    names,
    bindDrop,
    openPage,
    current,
    refreshRooms,
    enter,
    exit,
    peers,
    me,
  } = ui;
  const cloud = room?.scope === "cloud", pending = cloud && room.my_status === "pending";
  const admin = !cloud || room.owner_account_id === me;
  const base = room
    ? "/api/groups/" + encodeURIComponent(room.room_id)
    : "/api/groups";
  const people = new Set(
    (room?.users ?? [{ user_id: me }]).map((u) => u.user_id),
  );
  const namesById = new Map(
    (room?.users ?? []).map((u) => [u.user_id, u.display_name]),
  );
  const owner = people.has(me) ? me : [...people][0];
  const option = (value, label) =>
    '<option value="' + esc(value) + '">' + esc(label) + "</option>";
  const field = (id, label, control) =>
    '<label class="group-field" for="' +
    id +
    '"><span>' +
    label +
    "</span>" +
    control +
    "</label>";
  const page = openPage(
    room ? "groupManage" : "groupSetup",
    pending ? "群聊邀请" : room ? "群设置 / 成员" : "新建协作群",
    (pending ? '<p class="setup-label">'+esc(room.invited_by)+' 邀请你加入群聊「'+esc(room.title)+'」</p>'+(room.invite_note?'<p>'+esc(room.invite_note)+'</p>':"") : "") +
    (cloud ? '<div class="group-section"><h2>群成员</h2><div class="user-chips">'+room.users.map(u=>'<span class="chip">'+esc(u.display_name)+(u.status==="pending"?" · 待接受":"")+'</span>').join("")+'</div>'+room.members.filter(m=>m.owner_account_id!==me).map(m=>'<p>'+icon(m.harness)+' '+esc(m.display_name)+' · '+esc(m.owner_account_id)+(m.status==="muted"?" · 已静音":"")+'</p>').join("")+'</div>' : "") +
    field(
      "roomTitle",
      "群名",
      '<input id="roomTitle" maxlength="128" placeholder="群名" value="' +
        esc(room?.title || "") +
        '">',
    ) +
      '<div class="group-section"><h2>成员</h2><div class="group-cards" id="groupSelection"></div>' +
      '<div class="drop-area" id="groupDrop">从左侧 Harness 拖入会话，或在下方搜索</div>' +
      field(
        "memberSearch",
        "选择已有会话",
        '<input id="memberSearch" type="search" placeholder="搜索会话或 Harness">',
      ) +
      '<div id="members" class="session-matches" aria-label="已有会话"></div>' +
      '<details class="group-disclosure"><summary>按 Harness 新建会话</summary><div class="group-grid">' +
      field(
        "newHarness",
        "Harness",
        '<select id="newHarness">' +
          ["codex", "deepseek"].map((h) => option(h, names[h])).join("") +
          "</select>",
      ) +
      field(
        "newCwd",
        "Codex 工作目录",
        '<input id="newCwd" placeholder="已有目录的绝对路径">',
      ) +
      '</div><button class="btn" id="newDraft">添加空白会话</button><p class="hint">Codex 和 DSH 可创建空白会话；其他端可在上方选择已有会话。</p></details></div>' +
      '<details class="group-disclosure" id="advancedGroup"><summary>高级协作规则</summary>' +
      field(
        "unmentioned",
        "未点名时",
        '<select id="unmentioned">' +
          option("none", "不唤醒") +
          option("last_speaker", "上次发言的 Agent") +
          option("all", "所有活跃成员") +
          "</select>",
      ) +
      '<div class="group-limits">' +
      [
        ["perLimit", "每人 Agent 上限", 1, 5, room?.max_agents_per_user ?? ""],
        ["totalLimit", "全群 Agent 上限", 2, 12, room?.max_total_agents ?? 6],
        ["hops", "接力跳数上限", 0, 8, room?.max_agent_hops ?? 2],
      ]
        .map(([id, label, min, max, n]) =>
          field(
            id,
            label,
            '<input id="' +
              id +
              '" type="number" min="' +
              min +
              '" max="' +
              max +
              '" value="' +
              n +
              '">',
          ),
        )
        .join("") +
      "</div>" +
      '<div data-cloud-only><span class="setup-label">群内联系人</span><div class="user-chips" id="userChips"></div>' +
      field(
        "roomUsersExtra",
        "其他账号",
        '<input id="roomUsersExtra" placeholder="以空格或逗号分隔">',
      ) +
      field("groupInviteNote","邀请备注（可选）", '<input id="groupInviteNote" maxlength="200" placeholder="说明这次协作的目的">') +
      "</div></details>" +
      '<div class="actions">' +
      (pending ? '<button class="btn" id="declineGroup">拒绝邀请</button>' : room && admin ? '<button class="btn" id="deleteRoom">解散群聊</button>' : "") +
      '<button class="btn btn-primary" id="createGroup">' +
      (pending ? "接受邀请" : room ? "保存群设置" : "创建群聊") +
      "</button></div>",
  );
  $("workspace").querySelector(".setup-body").classList.add("group-setup");
  if (cloud) {
    $("roomTitle").readOnly = !admin || pending;
    for(const id of ["unmentioned","perLimit","totalLimit","hops"]) $(id).disabled=!admin || pending;
    $("newHarness").closest("details").hidden=true;
    if(pending) $("advancedGroup").hidden=true;
  }
  $("unmentioned").value = room?.unmentioned_policy || "none";
  const err = (text) => {
    if (current(page)) $("setupError").textContent = text;
  };
  let busy = false;
  const draft = (room?.members || [])
    .filter((m) => m.status !== "removed" && (!cloud || m.owner_account_id===me))
    .map((m) => ({ ...m, persisted: true }));
  const choices = page.options;
  const accounts = () =>
    new Set([
      ...people,
      ...$("roomUsersExtra")
        .value.split(/[\s,，]+/)
        .filter(Boolean),
    ]);
  const userRows = () =>
    [...accounts()].map((user_id) => ({
      user_id,
      display_name: namesById.get(user_id) ?? user_id,
    }));
  const invitees=()=> [...accounts()].filter(id=>id!==me && (!cloud || !room.users.some(u=>u.account_id===id)));
  const cloudDraft=()=>cloud || (!room && invitees().length>0);
  const ownCloudAgents = () => draft.map(m => ({member_id:m.persisted ? m.member_id : undefined, harness:m.harness, thread_id:m.thread_id,
    handle:m.handle, display_name:m.display_name, status:m.status, note:m.note}));
  const selected = (t) =>
    draft.some((m) => m.harness === t.harness && m.thread_id === t.thread_id);
  function rules() {
    if (!$("roomTitle").value.trim()) throw Error("请输入群名");
    for (const id of ["perLimit", "totalLimit", "hops"])
      if (!$(id).reportValidity()) throw Error("请检查上限设置");
    return {
      title: $("roomTitle").value.trim(),
      users: userRows(),
      unmentioned_policy: $("unmentioned").value,
      max_agents_per_user: Number(
        $("perLimit").value || (accounts().size === 1 ? 5 : 2),
      ),
      max_total_agents: Number($("totalLimit").value),
      max_agent_hops: Number($("hops").value),
    };
  }
  function paintPeople() {
    $("perLimit").placeholder = accounts().size === 1 ? "5" : "2";
    const ids = new Set([owner, ...people, ...peers().filter(Boolean)]);
    $("newHarness").closest("details").hidden = cloudDraft();
    $("userChips").innerHTML = [...ids]
      .map(
        (id) =>
          '<button type="button" class="user-chip" data-peer="' +
          esc(id) +
          '" aria-pressed="' +
          people.has(id) +
          '" ' +
          (id === owner || cloud && room.users.some(u=>u.account_id===id) ? "disabled" : "") +
          ">" +
          esc(id) +
          (id === owner ? "（我方）" : "") +
          "</button>",
      )
      .join("");
  }
  function paintChoices() {
    const query = $("memberSearch").value.trim().toLowerCase();
    $("members").innerHTML =
      choices
        .map((t, i) => {
          if (
            !(t.title + " " + t.harness + " " + names[t.harness])
              .toLowerCase()
              .includes(query)
          )
            return "";
          return (
            '<label class="group-choice"><input type="checkbox" data-pick="' +
            i +
            '" ' +
            (selected(t) ? "checked" : "") +
            (draft.some(
              (m) =>
                m.persisted &&
                m.thread_id === t.thread_id &&
                m.harness === t.harness,
            )
              ? " disabled"
              : "") +
            ">" +
            icon(t.harness) +
            "<span>" +
            esc(t.title || t.thread_id) +
            "</span></label>"
          );
        })
        .join("") || '<div class="empty-note">没有匹配的会话</div>';
  }
  function paintMembers() {
    $("groupSelection").innerHTML = draft
      .map((m, i) => {
        const input = (key, label, max) =>
          '<label class="group-field"><span>' +
          label +
          '</span><input data-key="' +
          key +
          '" maxlength="' +
          max +
          '" value="' +
          esc(m[key]) +
          '"></label>';
        return (
          '<article class="group-card" data-member="' +
          i +
          '"><header>' +
          icon(m.harness) +
          "<strong>" +
          esc(m.title || m.display_name) +
          "</strong>" +
          (m.status === "muted" ? '<span class="chip">已静音</span>' : "") +
          '</header><div class="group-grid">' +
          input("display_name", "显示名", 100) +
          input("handle", "@称呼", 100) +
          input("note", "备注", 500) +
          (!cloudDraft() && accounts().size > 1
            ? '<label class="group-field"><span>所属用户</span><select data-key="owner_user_id" ' +
              (m.persisted ? "disabled" : "") +
              ">" +
              [...accounts()]
                .map(
                  (id) =>
                    "<option " +
                    (id === m.owner_user_id ? "selected" : "") +
                    ' value="' +
                    esc(id) +
                    '">' +
                    esc(id) +
                    "</option>",
                )
                .join("") +
              "</select></label>"
            : "") +
          '</div><div class="actions">' +
          (m.persisted && cloud ? '<button class="btn" data-op="mute">'+(m.status==="muted"?"恢复":"静音")+'</button>' : m.persisted
            ? '<button class="btn" data-op="save">保存成员</button><button class="btn" data-op="mute">' +
              (m.status === "muted" ? "恢复" : "静音") +
              "</button>"
            : "") +
          '<button class="btn" data-op="remove">移出</button></div></article>'
        );
      })
      .join("");
    $("createGroup").disabled =
      busy || !($("roomTitle").value.trim() && (room || draft.length || invitees().length));
    $("groupDrop").classList.toggle("bound", !!draft.length);
    paintChoices();
  }
  function add(t, kind) {
    if (kind === "existing" && selected(t)) return;
    const used = new Set([
      "所有人",
      "all",
      "everyone",
      ...draft.flatMap((m) => [
        m.display_name.toLowerCase(),
        m.handle.toLowerCase(),
      ]),
    ]);
    function unique(base) {
      let n = 1,
        name = base;
      while (used.has(name.toLowerCase())) name = base + "-" + ++n;
      return name;
    }
    const handle = unique(cloudDraft() ? me+" 的 Agent" : t.harness),
      title =
        (t.title || names[t.harness])
          .replace(/[@\r\n]/g, " ")
          .trim()
          .slice(0, 85) || handle;
    draft.push({
      ...t,
      kind,
      member_id: crypto.randomUUID(),
      handle,
      display_name: cloudDraft() ? handle : unique(title),
      note: "",
      status: "active",
      owner_user_id: owner,
    });
    paintMembers();
  }
  async function action(fn) {
    if (busy) return;
    busy = true;
    err("");
    $("createGroup").disabled = true;
    const form = $("workspace").querySelector(".setup-body");
    form.inert = true;
    try {
      await fn();
    } catch (e) {
      err(e.message);
    } finally {
      if (current(page)) {
        form.inert = false;
        busy = false;
        paintMembers();
      }
    }
  }
  $("groupSelection").oninput = (e) => {
    const key = e.target.dataset.key,
      card = e.target.closest("[data-member]");
    if (key && card) draft[Number(card.dataset.member)][key] = e.target.value;
  };
  $("groupSelection").onclick = (e) => {
    const op = e.target.closest("[data-op]")?.dataset.op,
      card = e.target.closest("[data-member]");
    if (!op || !card) return;
    const i = Number(card.dataset.member),
      m = draft[i];
    if (cloud || !m.persisted) {
      if(op==="mute") {m.status=m.status==="muted"?"active":"muted";paintMembers();return;}
      draft.splice(i, 1);
      paintMembers();
      return;
    }
    if (op === "remove" && !confirm("将 " + m.display_name + " 移出群聊？"))
      return;
    action(async () => {
      const patch =
        op === "mute"
          ? { status: m.status === "muted" ? "active" : "muted" }
          : { display_name: m.display_name, handle: m.handle, note: m.note };
      room = await api(
        base + "/members/" + encodeURIComponent(m.member_id),
        op === "remove" ? "DELETE" : "PATCH",
        op === "remove" ? undefined : patch,
      );
      if (op === "remove") draft.splice(i, 1);
      else
        Object.assign(
          m,
          room.members.find((x) => x.member_id === m.member_id),
        );
      await refreshRooms();
    });
  };
  $("members").onchange = (e) => {
    if (e.target.dataset.pick == null) return;
    const t = choices[Number(e.target.dataset.pick)];
    if (e.target.checked) add(t, "existing");
    else {
      const i = draft.findIndex(
        (m) =>
          m.thread_id === t.thread_id &&
          m.harness === t.harness &&
          !m.persisted,
      );
      if (i >= 0) draft.splice(i, 1);
      paintMembers();
    }
  };
  $("newHarness").onchange = () => {
    $("newCwd").closest("label").hidden = $("newHarness").value !== "codex";
  };
  $("newDraft").onclick = () => {
    const harness = $("newHarness").value,
      cwd = $("newCwd").value.trim();
    if (harness === "codex" && !cwd) {
      err("请填写 Codex 工作目录");
      $("newCwd").focus();
      return;
    }
    err("");
    add({ harness, cwd }, "new");
  };
  $("userChips").onclick = (e) => {
    const id = e.target.closest("[data-peer]")?.dataset.peer;
    if (!id || id === owner) return;
    if (people.has(id)) people.delete(id);
    else people.add(id);
    for (const m of draft)
      if (!m.persisted && !accounts().has(m.owner_user_id))
        m.owner_user_id = owner;
    paintPeople();
    paintMembers();
  };
  $("roomUsersExtra").oninput = () => {
    paintPeople();
    paintMembers();
  };
  $("memberSearch").oninput = paintChoices;
  $("roomTitle").oninput = () => {
    $("createGroup").disabled =
      busy || !($("roomTitle").value.trim() && (room || draft.length || invitees().length));
  };
  $("createGroup").onclick = () =>
    action(async () => {
      const config = rules();
      if(cloudDraft() && draft.some(m=>!m.thread_id))throw Error("跨设备群请选择已有的本机会话");
      if (!room) {
        const invited=invitees();
        room=await api(base,"POST",{...config,members:draft,...(invited.length?{scope:"cloud",invite_accounts:invited,
          note:$("groupInviteNote").value,agents:ownCloudAgents()}:{})});
      } else if(cloud) {
        if(pending) room=await api(base+"/accept","POST",{agents:ownCloudAgents()});
        else {
          if(admin) room=await api(base,"PATCH",config);
          room=await api(base+"/agents","PUT",{agents:ownCloudAgents()});
          const invited=invitees();
          if(invited.length)room=await api(base+"/invite","POST",{invite_accounts:invited,note:$("groupInviteNote").value});
        }
      }
      else {
        // Save room limits/owners first so newly added members are checked against the edited rules.
        room = await api(base, "PATCH", config);
        for (const m of draft.filter((m) => m.persisted)) {
          const original = room.members.find(
            (x) => x.member_id === m.member_id,
          );
          if (!original || original.status === "removed") continue;
          const values = {
            display_name: m.display_name,
            handle: m.handle,
            note: m.note,
          };
          if (Object.keys(values).some((k) => values[k] !== original[k]))
            room = await api(
              base + "/members/" + encodeURIComponent(m.member_id),
              "PATCH",
              values,
            );
        }
        for (const m of draft.filter((m) => !m.persisted)) {
          room = await api(base + "/members", "POST", m);
          Object.assign(
            m,
            room.members.find((x) => x.member_id === m.member_id),
            { persisted: true },
          );
        }
      }
      await refreshRooms();
      if (current(page)) await enter(room);
    });
  if (pending) $("declineGroup").onclick=()=>action(async()=>{await api(base+"/decline","POST",{});await refreshRooms();if(current(page))exit();});
  if ($("deleteRoom"))
    $("deleteRoom").onclick = () => {
      if (confirm(cloud ? "解散「" + room.title + "」？所有成员将无法再进入。" : "解散「" + room.title + "」并删除群聊记录？"))
        action(async () => {
          await api(base, "DELETE");
          await refreshRooms();
          if (current(page)) exit();
        });
    };
  bindDrop(page, $("groupDrop"), (t) => add(t, "existing"));
  paintPeople();
  paintMembers();
  try {
    const rows = await directory(null);
    if (current(page)) {
      choices.push(...rows);
      paintChoices();
    }
  } catch (e) {
    err(e.message);
  }
}
