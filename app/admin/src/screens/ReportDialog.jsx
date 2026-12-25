import { useState } from "react";
import { Alert, Button, Checkbox, Flex, Spin, Typography } from "antd";
import { useApi } from "../kit/api.js";
import { operationShort } from "../kit/copy.js";
import { DecisionDialog } from "../kit/DecisionDialog.jsx";
import { PersonLink } from "../kit/PersonLink.jsx";

/**
 * Each decision says what it changes (§2d). Disabling takes the REPORT id, so closing it and stopping the Agent cannot
 * come apart. Restoring takes the Agent id alone. Never tell the operator the Agent was stopped if it was gone already
 * (or stopped since the queue was read): what happened is the receipt's to say.
 */
const ACTIONS = {
  "agent.disable": {
    title: "停用这个 Agent",
    submit: "确认停用",
    consequence: "会同时处理这条举报。停用后只有主人能用这个 Agent。给其他人的回复会停止，排队的也会取消。",
    result: ({ agentGone, wasDisabled, ended }) => {
      if (agentGone) return "这个 Agent 已删除，已处理举报";
      const line = wasDisabled ? "这个 Agent 原已停用，已处理举报" : "已停用这个 Agent 并处理举报";
      return `${line} · 已结束 ${ended.running} 个正在进行的回复、${ended.queued} 个排队的回复`;
    },
  },
  "agent.enable": {
    title: "恢复 Agent",
    submit: "确认恢复",
    consequence: "只解除这个 Agent 的停用。不会恢复主人的账号，也不会改变举报的处理结果。",
    result: ({ wasDisabled }) => wasDisabled ? "已恢复 Agent" : "这个 Agent 原本就未停用",
  },
  "report.dismiss": {
    title: "驳回举报",
    submit: "确认驳回",
    consequence: "只把这条举报记为已驳回，别的都不变。",
    result: () => "已驳回举报",
  },
  // A justified one whose subject is not acted on from here (screens/Reports.jsx `only`).
  "report.handle": {
    title: "记为已处理",
    submit: "确认已处理",
    consequence: "只把这条举报记为已处理，别的都不变。",
    result: () => "已把举报记为已处理",
  },
  "report.material": {
    title: "查看举报材料",
    submit: "确认查看",
    consequence: "这次查看会记入操作记录。只能查看举报人提交的说明，以及举报人附上的那一条消息或被举报的形象图片。",
    result: () => "已记录本次查看",
  },
  // A message report (migration 150): the message goes for everybody, and its writer is told by mail.
  "message.hide": {
    title: "移除这条消息",
    submit: "确认移除",
    consequence: "会同时处理这条消息的所有举报。所有人看到的都会是“已被管理员移除”，内容和文件会删除，不能恢复。发消息的人（Agent 的消息则是它的主人）会收到一封邮件。",
    result: ({ told }) => (told ? "已移除这条消息，并已发邮件告诉发消息的人" : "已移除这条消息"),
  },
};

/** `message.hide` of some files alone (`files`, chosen in the material): the message stays. */
const HIDE_FILES = {
  submit: "确认移除",
  consequence: "会同时处理这条消息的所有举报。选中的文件会删除，不能恢复，大家在原来的位置看到的会是“已被管理员移除”。消息的其他内容都还在。发消息的人（Agent 的消息则是它的主人）会收到一封邮件。",
  result: ({ messageRemoved, files, told }) => messageRemoved ? ACTIONS["message.hide"].result({ told }) : `已移除 ${files} 个文件${told ? "，并已发邮件告诉发消息的人" : ""}`,
};

/** A file of the reported message, by its place in it: the site shows no picture here, and the reporter's words may name only a place. */
const fileLabel = (f) => `第 ${f.index} 个：${f.name}${f.inline ? "（图片）" : ""}`;

/** On every decision over what the reporter's own Agent said (`ownAgent`): an Agent's ban leaves its owner's own chat as it is. */
const OWN_AGENT = "这是举报人自己的 Agent 说的。可以移除这条消息，或者驳回举报；停用这个 Agent 对主人自己不起作用。";

/** An open report on an Agent already disabled (by another report, or the command line): the decision only records the outcome. */
const RECORD_DISABLED = { title: "记为已停用", consequence: "这个 Agent 已经停用；这条举报会记为已停用 Agent。" };

/**
 * What the decision does and to which Agent: its name when the list carries it (an operator with `people.read`; screens/Reports.jsx),
 * as text, never markup; its id beneath, as secondary text, whatever the operator may see.
 */
function Title({ text, row }) {
  // Whom it is about: the Agent; else the person (of a person's report or their message); else the group.
  const name = row.agent?.name ?? row.person?.name ?? row.groupTitle ?? null;
  const id = row.agentId ? `Agent ID：${row.agentId}` : row.personId ? `用户 ID：${row.personId}` : row.conversationId ? `群 ID：${row.conversationId}` : null;
  return (
    <Flex vertical gap={2} style={{ minWidth: 0, overflowWrap: "anywhere" }}>
      <span>{text}{name ? <>：{name}</> : null}</span>
      {id ? <Typography.Text type="secondary" style={{ fontSize: 12, fontWeight: "normal" }}>{id}</Typography.Text> : null}
    </Flex>
  );
}

/** `files`: with `message.hide`, the files to remove (`{id, label}`), else the whole message. `onFiles(files | undefined)`: opens that decision from the material; null when there is none to take. */
export function ReportDialog({ command, row, files, onFiles = null, onReceipt, onClose }) {
  const api = useApi();
  const [material, setMaterial] = useState(null);
  const action = files ? { title: `移除 ${files.length} 个文件`, ...HIDE_FILES } : command === "agent.disable" && row.disabled ? { ...ACTIONS[command], ...RECORD_DISABLED } : ACTIONS[command];
  const restore = command === "agent.enable";
  const read = command === "report.material";

  // §2f: there is no request for material until the recorded action answers. Use the receipt's report and operation for BOTH
  // reads. Keep the answer only in this dialog (no query cache, no storage), never opening it again on a focus or a re-render.
  const recorded = ({ receipt }) => {
    const base = `/api/admin/reports/${encodeURIComponent(receipt.result.reportId)}`;
    const grant = `?operation=${encodeURIComponent(receipt.operationId)}`;
    api.get(`${base}/material${grant}`).then(
      (m) => setMaterial({ ...m, picture: m.kind === "look" && m.hasPicture ? `${base}/picture${grant}` : null }),
      (err) => setMaterial({ error: err.line }),
    );
  };
  return (
    <DecisionDialog
      command={command}
      // Only disabling an active Agent or removing a message gets a red button.
      danger={(command === "agent.disable" && !row.disabled) || command === "message.hide" ? "stops-someone" : "normal"}
      target={restore ? row.agentId : row.id}
      title={<Title text={action.title} row={row} />}
      fields={restore ? null : (
        <>
          {row.ownAgent ? <Typography.Paragraph>{OWN_AGENT}</Typography.Paragraph> : null}
          <Typography.Paragraph style={{ overflowWrap: "anywhere" }}>举报 ID：{row.id}</Typography.Paragraph>
          {row.person?.disabled ? <Typography.Paragraph>这个账号现在已停用。<PersonLink id={row.person.id}>打开个人页</PersonLink></Typography.Paragraph> : null}
          {files?.map((f) => <Typography.Paragraph key={f.id} style={{ overflowWrap: "anywhere" }}>{f.label}</Typography.Paragraph>)}
        </>
      )}
      toInput={() => restore ? { agentId: row.agentId } : { reportId: row.id, ...(files ? { files: files.map((f) => f.id) } : {}) }}
      consequence={action.consequence}
      submitText={() => action.submit}
      receiptLine={({ receipt }) => `${action.result(receipt.result)} · ${operationShort(receipt.operationId)}`}
      receiptExtra={read ? () => <Material value={material} onFiles={onFiles} /> : null}
      onReceipt={read ? recorded : onReceipt}
      onClose={onClose}
    />
  );
}

/** A note is plain text, including any markup. The picture can disappear even between the two reads: never try a newer one. */
function Material({ value, onFiles }) {
  const [missing, setMissing] = useState(false);
  if (!value) return <Spin />;
  if (value.error) return <Alert type="error" showIcon title={value.error} />;
  return (
    <div style={{ minWidth: 0, maxWidth: "100%", textAlign: "left" }}>
      {value.note ? (
        <>
          <Typography.Text strong>举报人的说明：</Typography.Text>
          <Typography.Paragraph style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{value.note}</Typography.Paragraph>
        </>
      ) : <Typography.Paragraph>举报人没有填写说明</Typography.Paragraph>}
      {value.kind === "message" ? (
        value.message ? (
          <>
            <Typography.Text strong>举报人附上的消息：</Typography.Text>
            {value.message.text || !value.message.more ? <Typography.Paragraph style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{value.message.text || "（没有文字）"}</Typography.Paragraph> : null}
            {value.message.more?.map((m) => (
              <div key={m.label}>
                <Typography.Text type="secondary">{`${m.label}：`}</Typography.Text>
                <Typography.Paragraph style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{m.text}</Typography.Paragraph>
              </div>
            ))}
            {value.message.files.length > 0 ? <Files message={value.message} onFiles={onFiles} /> : null}
          </>
        ) : <Typography.Text type="secondary">举报人没有附上这条消息，或这条消息已被移除</Typography.Text>
      ) : null}
      {value.kind === "look" ? (
        value.picture && !missing ? (
          <img src={value.picture} alt="被举报的形象图片" referrerPolicy="no-referrer" style={{ maxWidth: "100%", height: "auto" }} onError={() => setMissing(true)} />
        ) : <Typography.Text type="secondary">被举报的形象图片已无法查看</Typography.Text>
      ) : null}
    </div>
  );
}

/** The reported message's files: their names; where some can be removed and leave something of the message, a box each and the way to do it. */
function Files({ message: { text, files, more }, onFiles }) {
  const [chosen, setChosen] = useState([]);
  // (All there is to a message without words, a question or a draft is the message.)
  const alone = !text && !more;
  if (!onFiles || (files.length === 1 && alone)) return <Typography.Paragraph type="secondary">附带的文件：{files.map((f) => f.name).join("、")}</Typography.Paragraph>;
  const labelled = files.map((f) => ({ id: f.id, label: fileLabel(f) }));
  return (
    <Flex vertical gap={8} align="flex-start">
      <Typography.Text type="secondary">附带的文件：</Typography.Text>
      <Checkbox.Group value={chosen} onChange={setChosen} style={{ flexDirection: "column", gap: 8 }}>
        {labelled.map((f) => <Checkbox key={f.id} value={f.id} style={{ overflowWrap: "anywhere" }}>{f.label}</Checkbox>)}
      </Checkbox.Group>
      <Button
        danger
        disabled={chosen.length === 0}
        onClick={() => onFiles(chosen.length === files.length && alone ? undefined : labelled.filter((f) => chosen.includes(f.id)))}
      >
        只移除选中的文件
      </Button>
    </Flex>
  );
}
