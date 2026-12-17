import { useState } from "react";
import { Alert, App as AntApp, Badge, Button, Card, Flex, Input, Radio, Space, Tag, Typography } from "antd";
import { useApi } from "../kit/api.js";
import { AUDIENCES, JOBS, MODELS_LINE, NO_LINK_FOR_ME, audienceLabel, operationShort, priceUnknownLine, recipientLine, replyLine, siteSpendLine, tierHint, tierLabel, tierOptions, trialLine } from "../kit/copy.js";
import { DataTable } from "../kit/DataTable.jsx";
import { commandLabel, formatTime } from "../kit/format.js";
import { navigate } from "../kit/router.js";
import { useSiteCommand } from "../kit/siteCommand.jsx";
import { AddVendorDrawer, ConnectionDrawer, Loading, SiteDrawer, useReread, useSite } from "./SiteParts.jsx";

/**
 * 模型与功能 (docs/design/2026-12-16-admin-models-and-services.md, slice 1): the models people may choose — each with its vendor, 免费 or
 * 付费 and what one ordinary reply costs, how many Agents use it, and whom it is offered to — and the models Haiyo's own jobs use
 * (memory, describing a look). 设置 changes a model's name, 免费/付费 and whom it is offered to (`site.publish`); 换 gives a job another
 * model once that model answered a trial (for looks: described a picture); 添加模型 connects a vendor or offers another model of one;
 * 历史版本 lists the last versions, each earlier one with 恢复到这一版 (`site.restore`: its models and jobs together), the oldest being
 * 部署时的设置. No price is typed anywhere: a connection's model costs what its vendor officially charges. The owner's (`site.models`).
 */

export function ModelsScreen() {
  const site = useSite();
  const reread = useReread();
  const { run, prompt } = useSiteCommand();
  const { message } = AntApp.useApp();
  const [drawer, setDrawer] = useState(null);
  if (!site.data) return <Loading query={site} />;
  const page = site.data;
  const close = () => setDrawer(null);
  const done = () => {
    setDrawer(null);
    void reread();
  };

  const broken = page.models.filter((m) => !m.usable);
  const columns = [
    {
      title: "模型",
      key: "model",
      render: (_, m) => (
        <div>
          <Space size={6} wrap>
            <Typography.Text strong>{m.label}</Typography.Text>
            {m.audience === "me" ? <Tag color="blue">只给我试</Tag> : m.audience === "no_new" ? <Tag>不给新的人选</Tag> : null}
          </Space>
          <div>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {m.vendor}
              {m.vision ? "" : " · 看不了图"}
            </Typography.Text>
            {m.audience === "all" && m.offer ? (
              <Typography.Text type="secondary" style={{ display: "block", fontSize: 12 }}>
                {m.offer.line}{m.offer.blocked ? "已经给大家用的模型可以继续用。" : ""}
              </Typography.Text>
            ) : null}
          </div>
        </div>
      ),
    },
    {
      title: "给大家",
      key: "tier",
      render: (_, m) => (
        <div>
          <Tag color={m.tier === "paid" ? "gold" : "green"}>{tierLabel(m.tier)}</Tag>
          <div>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {m.tier === "none" ? (Number(m.officialReplyMicro) > 0 ? "官方价格查到了，去设置里选免费或付费" : null) : replyLine(m.replyMicro)}
            </Typography.Text>
          </div>
        </div>
      ),
    },
    { title: "在用", key: "agents", render: (_, m) => `${m.agents} 个 Agent` },
    {
      title: "最近",
      key: "state",
      render: (_, m) => (m.usable ? <Badge status="success" text="能用" /> : <Badge status="error" text="没有密钥" />),
    },
    {
      title: "",
      key: "act",
      render: (_, m) => (
        <Button size="small" onClick={() => setDrawer({ kind: "model", id: m.id })}>
          设置
        </Button>
      ),
    },
  ];
  const jobRows = JOBS.map((j) => ({ ...j, model: page.models.find((m) => m.id === page.jobs[j.key]?.id) ?? null }));
  const jobColumns = [
    {
      title: "功能",
      key: "job",
      render: (_, j) => (
        <div>
          <Typography.Text strong>{j.label}</Typography.Text>
          <div>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {j.hint}
            </Typography.Text>
          </div>
        </div>
      ),
    },
    { title: "现在用", key: "model", render: (_, j) => (j.model ? j.model.label : <Typography.Text type="secondary">还没有</Typography.Text>) },
    {
      title: "",
      key: "act",
      render: (_, j) => (
        <Button size="small" onClick={() => setDrawer({ kind: "job", job: j.key })}>
          换
        </Button>
      ),
    },
  ];

  const model = drawer?.kind === "model" ? page.models.find((m) => m.id === drawer.id) : null;
  const connection = drawer?.kind === "connection" ? page.connections.find((c) => c.id === drawer.id) : null;
  return (
    <div>
      <Flex align="center" justify="space-between" wrap gap={8} style={{ margin: "16px 0 8px" }}>
        <Typography.Title level={4} style={{ margin: 0 }}>
          模型与功能
        </Typography.Title>
        {page.versions.length > 1 ? <Button onClick={() => setDrawer({ kind: "versions" })}>历史版本</Button> : null}
      </Flex>
      <Typography.Paragraph type="secondary">{MODELS_LINE}</Typography.Paragraph>
      {page.spent ? <Typography.Paragraph>{siteSpendLine(page.spent)}</Typography.Paragraph> : null}
      {broken.length > 0 ? (
        <Alert type="error" showIcon style={{ marginBottom: 12 }} title={`${broken.map((m) => m.label).join("、")} 现在用不了：还没有密钥。`} action={<Button size="small" onClick={() => navigate("/vendors")}>去供应商</Button>} />
      ) : (
        <Typography.Paragraph>
          <Badge status="success" text="都正常" />
        </Typography.Paragraph>
      )}
      <Flex align="center" justify="space-between" wrap gap={8} style={{ margin: "16px 0 8px" }}>
        <Typography.Title level={5} style={{ margin: 0 }}>
          大家能选的模型
        </Typography.Title>
        <Button type="primary" onClick={() => setDrawer({ kind: "add" })}>
          添加模型
        </Button>
      </Flex>
      <DataTable rowKey="id" columns={columns} dataSource={page.models} pagination={false} locale={{ emptyText: "还没有模型。点「添加模型」，接上一家供应商" }} />
      <Typography.Title level={5} style={{ margin: "24px 0 8px" }}>
        Haiyo 自己要用的
      </Typography.Title>
      <DataTable rowKey="key" columns={jobColumns} dataSource={jobRows} pagination={false} />

      {model ? <ModelDrawer page={page} model={model} run={run} onClose={close} onDone={done} /> : null}
      {drawer?.kind === "job" ? <JobDrawer page={page} job={drawer.job} run={run} onClose={close} onDone={done} /> : null}
      {drawer?.kind === "versions" ? <VersionsDrawer page={page} run={run} onClose={close} onDone={done} message={message} /> : null}
      {drawer?.kind === "add" ? <AddVendorDrawer page={page} run={run} onClose={close} onDone={done} onOpenConnection={(id) => setDrawer({ kind: "connection", id })} /> : null}
      {connection ? <ConnectionDrawer page={page} connection={connection} run={run} onClose={close} onDone={(closeIt) => (closeIt ? done() : void reread())} /> : null}
      {prompt}
    </div>
  );
}

/** 设置: its name, 免费/付费, whom it is offered to — only what changes is sent. */
function ModelDrawer({ page, model, run, onClose, onDone }) {
  const { message } = AntApp.useApp();
  const [label, setLabel] = useState(model.label);
  const official = model.officialReplyMicro === undefined ? model.replyMicro : model.officialReplyMicro;
  const options = tierOptions(model);
  // Leave a changed offer unselected. Editing the name alone must never change its price.
  const [selected, setTier] = useState(model.tier);
  const tier = options.some((o) => o.value === selected) ? selected : null;
  const micro = model.tier === "none" ? official : model.replyMicro;
  const [audience, setAudience] = useState(model.audience);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const change = {
    id: model.id,
    ...(label.trim() !== model.label && label.trim() !== "" ? { label: label.trim() } : {}),
    ...(tier !== null && tier !== model.tier ? { tier } : {}),
    ...(audience !== model.audience ? { audience } : {}),
  };
  const changed = Object.keys(change).length > 1;
  // (A model one of Haiyo's own jobs uses carries everybody's words: it is never the operator's alone.)
  const job = JOBS.find((j) => page.jobs[j.key]?.id === model.id);
  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const r = await run("site.publish", { expected: page.version, models: [change] });
      message.success(`已保存，从下一条回复开始 · ${operationShort(r.receipt.operationId)}`);
      onDone();
    } catch (err) {
      if (err?.code !== "cancelled") setError(err?.line ?? String(err));
    } finally {
      setSaving(false);
    }
  };
  return (
    <SiteDrawer
      title={model.label}
      onClose={onClose}
      footer={
        <Flex justify="flex-end">
          <Button type="primary" disabled={!changed} loading={saving} onClick={save}>
            保存
          </Button>
        </Flex>
      }
    >
      <Typography.Text strong>名称</Typography.Text>
      <Input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={100} aria-label="名称" style={{ margin: "6px 0 16px" }} />
      <Typography.Text strong style={{ display: "block", marginBottom: 6 }}>
        给大家
      </Typography.Text>
      {options.length > 0 && <Radio.Group optionType="button" value={tier} onChange={(e) => setTier(e.target.value)} options={options} />}
      <Typography.Paragraph type="secondary" style={{ fontSize: 12, margin: "6px 0 16px" }}>
        {!options.length ? priceUnknownLine(page.prices, undefined, model.tiers) : tier === "none" || options[0].value === "none" ? tierHint("none") :
          `${tier ? tierHint(tier) + "，" : ""}${replyLine(micro)}。价格跟着供应商的官方价，这里不能改。`}
      </Typography.Paragraph>
      <Typography.Text strong style={{ display: "block", marginBottom: 6 }}>
        给谁选
      </Typography.Text>
      <Radio.Group value={audience} onChange={(e) => setAudience(e.target.value)} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {AUDIENCES.map((a) => (
          <Radio key={a.value} value={a.value} disabled={(a.value === "all" && model.audience !== "all" && model.offer?.blocked) || (a.value === "me" && ((!page.linked && model.audience !== "me") || job !== undefined))}>
            {a.label}
            <Typography.Text type="secondary" style={{ display: "block", fontSize: 12 }}>
              {a.value === "me" && job !== undefined ? `「${job.label}」在用它，先在下面给它换一个模型` : a.value === "me" && !page.linked ? NO_LINK_FOR_ME : a.value === "no_new" ? `在用的 ${model.agents} 个 Agent 照常回复` : a.hint}
            </Typography.Text>
          </Radio>
        ))}
      </Radio.Group>
      {model.audience !== "all" && (audience === "all" || model.offer?.blocked) ? (
        <Typography.Paragraph type="secondary" style={{ marginTop: 8 }}>{recipientLine(model.vendor)}</Typography.Paragraph>
      ) : null}
      {model.offer ? <Typography.Paragraph type="secondary" style={{ marginTop: 8 }}>{model.offer.line}</Typography.Paragraph> : null}
      {error ? <Alert type="error" showIcon title={error} style={{ marginTop: 16 }} /> : null}
    </SiteDrawer>
  );
}

/** 换: a job's model — any of the list (for looks: one that sees), tried once, then given the job. */
function JobDrawer({ page, job, run, onClose, onDone }) {
  const api = useApi();
  const { message } = AntApp.useApp();
  const now = page.jobs[job]?.id ?? null;
  const [to, setTo] = useState(now);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const label = JOBS.find((j) => j.key === job)?.label ?? job;
  // Only models offered to everybody: one the operator alone may try never carries everybody's words.
  const choices = page.models.filter((m) => m.audience !== "me").sort((a, b) => Number(job === "look" && !a.vision) - Number(job === "look" && !b.vision) || (BigInt(a.replyMicro) < BigInt(b.replyMicro) ? -1 : 1));
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const t = await api.post("/api/admin/site/trials", { siteModel: to });
      if (!t.ok) return setError(trialLine(t));
      const tried = await api.post(`/api/admin/site/trials/${t.trial.id}/models`, { model: t.trial.models[0].name });
      if (!tried.ok) return setError(trialLine(tried));
      if (job === "look" && tried.tried.vision !== true) return setError("试过了，但它没能说出图里是什么，不能用来描述样子");
      const r = await run("site.publish", { expected: page.version, jobs: { [job]: to }, trialId: t.trial.id });
      message.success(`已换上，从下一次开始用 · ${operationShort(r.receipt.operationId)}`);
      onDone();
    } catch (err) {
      if (err?.code !== "cancelled") setError(err?.line ?? String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SiteDrawer
      title={label}
      onClose={onClose}
      footer={
        <Flex justify="flex-end">
          <Button type="primary" disabled={to === null || to === now} loading={busy} onClick={save}>
            试一次，然后换上
          </Button>
        </Flex>
      }
    >
      <Radio.Group value={to} onChange={(e) => setTo(e.target.value)} style={{ display: "flex", flexDirection: "column", gap: 8, width: "100%" }}>
        {choices.map((m) => {
          const blind = job === "look" && !m.vision;
          return (
            <Card key={m.id} size="small" styles={{ body: { padding: "8px 12px" } }}>
              <Radio value={m.id} disabled={blind || !m.usable || (m.id !== now && m.offer?.job)}>
                <Typography.Text strong>{m.label}</Typography.Text>
                <Typography.Text type="secondary" style={{ display: "block", fontSize: 12 }}>
                  {m.vendor} · {blind ? "看不了图，做不了这件事" : m.id === now ? "现在用" : replyLine(m.replyMicro)}
                  {m.id !== now && m.offer ? ` · ${m.offer.line}` : ""}
                </Typography.Text>
              </Radio>
            </Card>
          );
        })}
      </Radio.Group>
      {error ? <Alert type="error" showIcon title={error} style={{ marginTop: 16 }} /> : null}
    </SiteDrawer>
  );
}

/**
 * 历史版本: the last versions, newest first — the one in use now, then each earlier one with 恢复到这一版, and 部署时的设置 last. Restoring
 * writes that version again as the newest (its models and the jobs' choices together); a model Agents are on stays for them.
 */
function VersionsDrawer({ page, run, onClose, onDone, message }) {
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  const restore = async (version) => {
    setBusy(version);
    setError(null);
    try {
      const r = await run("site.restore", { expected: page.version, version });
      const kept = r.receipt.result.kept ?? [];
      message.success(`已恢复${kept.length > 0 ? `；${kept.map((id) => page.models.find((m) => m.id === id)?.label ?? id).join("、")} 还有人在用，留着但不再给新的人选` : ""} · ${operationShort(r.receipt.operationId)}`);
      onDone();
    } catch (err) {
      if (err?.code !== "cancelled") setError(err?.line ?? String(err));
    } finally {
      setBusy(null);
    }
  };
  return (
    <SiteDrawer title="历史版本" onClose={onClose}>
      <Typography.Paragraph type="secondary">恢复之后，模型的设置和 Haiyo 自己要用的模型都回到那一版。正在用某个模型的 Agent 不受影响。</Typography.Paragraph>
      <Flex vertical gap={8}>
        {page.versions.map((v, i) => (
          <Card key={v.id} size="small" styles={{ body: { padding: "8px 12px" } }}>
            <Flex align="center" justify="space-between" gap={8} wrap>
              <div>
                <Typography.Text strong>{v.id === "0" ? "部署时的设置" : v.at ? formatTime(v.at) : `第 ${v.id} 版`}</Typography.Text>
                <Typography.Text type="secondary" style={{ display: "block", fontSize: 12 }}>
                  {v.id === "0" ? "还没在后台改过的样子" : v.command ? commandLabel(v.command) : "之前的设置"}
                </Typography.Text>
              </div>
              {i === 0 ? (
                <Tag color="green">现在用的</Tag>
              ) : (
                <Button size="small" loading={busy === v.id} disabled={busy !== null && busy !== v.id} onClick={() => restore(v.id)}>
                  恢复到这一版
                </Button>
              )}
            </Flex>
          </Card>
        ))}
      </Flex>
      {error ? <Alert type="error" showIcon title={error} style={{ marginTop: 16 }} /> : null}
    </SiteDrawer>
  );
}

export { audienceLabel };
