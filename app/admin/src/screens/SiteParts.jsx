import { useEffect, useRef, useState } from "react";
import { Alert, App as AntApp, Badge, Button, Card, Checkbox, Descriptions, Drawer, Flex, Input, Radio, Space, Spin, Tag, Typography } from "antd";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { newOperationId, useApi } from "../kit/api.js";
import { AUDIENCES, KEY_NEEDED, KEY_PREFIXES, NO_LINK_FOR_ME, operationShort, priceUnknownLine, recipientLine, replyLine, tierHint, tierOptions, trialLine } from "../kit/copy.js";
import { useNarrow } from "../kit/narrow.js";

/**
 * What 模型与功能 and 供应商 share (docs/design/2026-12-16-admin-models-and-services.md, slice 1): the one read both pages show
 * (`GET /api/admin/site`), connecting a vendor (choose it, paste the key: tried at once, its models listed and the cheapest tried,
 * offered to everybody or first to the operator alone), and a connection opened (its key changed, more of its models offered, taken
 * back). Each change carries the version or revision the page showed.
 */

export const SITE = ["site"];

export function useSite() {
  const api = useApi();
  return useQuery({
    queryKey: SITE,
    queryFn: () => api.get("/api/admin/site"),
    // Let a banner disappear at the actual end of the rest, without polling a healthy site.
    refetchInterval: ({ state }) => {
      const ends = (state.data?.models ?? []).filter(m => m.rest?.until).map(m => Date.parse(m.rest.until));
      const wait = Math.min(...ends) - Date.now();
      return Number.isFinite(wait) && wait > 0 ? wait : false;
    },
  });
}

/** Read the page again (after a change, or a refusal that says someone else changed it). */
export function useReread() {
  const qc = useQueryClient();
  return () => qc.invalidateQueries({ queryKey: SITE });
}

export function useSiteDrawer() {
  const site = useSite();
  const reread = useReread();
  const api = useApi();
  const run = (name, input) => api.command(name, { operationId: newOperationId(), input, reasonCategory: "other" });
  const { message } = AntApp.useApp();
  const [drawer, setDrawer] = useState(null);
  const close = () => setDrawer(null);
  const done = () => {
    setDrawer(null);
    void reread();
  };
  const connection = drawer?.kind === "connection" ? site.data?.connections.find((c) => c.id === drawer.id) : null;
  return { site, reread, run, message, drawer, setDrawer, close, done, connection };
}

/** A drawer as wide as a phone, or 480 px beside the page. */
export function SiteDrawer({ title, open = true, onClose, children, footer = null }) {
  const narrow = useNarrow();
  return (
    <Drawer open={open} title={title} onClose={onClose} size={narrow ? "100%" : 480} footer={footer} destroyOnHidden styles={{ body: { paddingTop: 12 } }}>
      {children}
    </Drawer>
  );
}

/** One ordinary reply's price, and 免费/付费, as one small line. */
export const priceOf = (replyMicro) => replyLine(replyMicro);

/** The vendor a key's known prefix says it is of (the service says the same: app/service/src/site-vendors.ts). */
export const keyVendorOf = (key) => KEY_PREFIXES.find((p) => key.startsWith(p.prefix)) ?? null;

/** A trial's model list, each with its price and what it can do: one checkbox each, the tried ones marked. */
function ModelChoices({ models, chosen, tried, onToggle, prices }) {
  if (models.length === 0) return <Typography.Text type="secondary">这家没有列出能用的模型。</Typography.Text>;
  return (
    <Flex vertical gap={8} data-testid="model-choices">
      {models.map((m) => {
        const t = tried[m.name];
        const off = !m.tiers?.length;
        return (
          <Card key={m.name} size="small" styles={{ body: { padding: "8px 12px" } }}>
            <Checkbox checked={chosen.includes(m.name)} disabled={off} onChange={() => onToggle(m.name)} aria-label={m.label}>
              <Typography.Text strong>{m.label}</Typography.Text>
            </Checkbox>
            <div style={{ marginLeft: 24 }}>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {off || m.replyMicro === null ? priceUnknownLine(prices, undefined, m.tiers) : priceOf(m.replyMicro)}
                {m.vision ? " · 能看图" : " · 看不了图"}
              </Typography.Text>
              {t ? (
                <div>
                  {t.running ? (
                    <Badge status="processing" text="正在试……" />
                  ) : t.error ? (
                    <Badge status="error" text={t.error} />
                  ) : (
                    <Badge status="success" text={`试过了，能用${t.tools ? " · 会用工具" : " · 不会用工具"}${t.vision === true ? " · 能看图" : ""}`} />
                  )}
                </div>
              ) : null}
            </div>
          </Card>
        );
      })}
    </Flex>
  );
}

/**
 * The models of a trial to offer: each ticked one is tried at once (one sentence, its tool, a picture when it is said to see); 免费 or
 * 付费 for each (preset: 免费 when one ordinary reply costs a point or less); then 给大家用 or 先只给我自己试 — `connection.save`.
 */
function OfferModels({ trial, page, run, onDone, preselect = true }) {
  const api = useApi();
  const { message } = AntApp.useApp();
  const priced = trial.models.filter((m) => m.tiers?.includes("free")).sort((a, b) => (BigInt(a.replyMicro) < BigInt(b.replyMicro) ? -1 : 1));
  const [chosen, setChosen] = useState(() => (preselect && priced[0] ? [priced[0].name] : []));
  const [tried, setTried] = useState({});
  const [tiers, setTiers] = useState({});
  const [saving, setSaving] = useState(null);
  const [error, setError] = useState(null);
  const tierOf = (m) => tiers[m.name] ?? (m.tiers[0] === "none" ? "none" : BigInt(m.replyMicro) <= 1_000_000n ? "free" : "paid");

  const tryOne = async (name) => {
    setTried((t) => ({ ...t, [name]: { running: true } }));
    try {
      const r = await api.post(`/api/admin/site/trials/${trial.id}/models`, { model: name });
      setTried((t) => ({ ...t, [name]: r.ok ? { ...r.tried } : { error: trialLine(r) } }));
    } catch (err) {
      setTried((t) => ({ ...t, [name]: { error: err?.line ?? String(err) } }));
    }
  };
  // The preselected model is tried as soon as it is shown (once, whatever the renders).
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    for (const name of chosen) void tryOne(name);
  }, []);
  const toggle = (name) => {
    setChosen((c) => (c.includes(name) ? c.filter((x) => x !== name) : [...c, name]));
    if (!chosen.includes(name) && !tried[name]) void tryOne(name);
  };
  const ready = page.prices?.known && chosen.length > 0 && chosen.every((n) => tried[n] && !tried[n].running && !tried[n].error);

  const save = async (audience) => {
    setSaving(audience);
    setError(null);
    try {
      const models = chosen.map((name) => ({ model: name, tier: tierOf(trial.models.find((m) => m.name === name)), audience }));
      const r = await run("connection.save", { trialId: trial.id, expected: page.version, models });
      message.success(`${audience === "me" ? "只有你自己能选到" : "大家现在就能选到"} · ${operationShort(r.receipt.operationId)}`);
      onDone();
    } catch (err) {
      setError(err?.line ?? String(err));
    } finally {
      setSaving(null);
    }
  };

  const picked = trial.models.filter((m) => chosen.includes(m.name));
  const notices = picked.map((m) => m.offer).filter(Boolean);
  const blocked = notices.some((notice) => notice.blocked);
  return (
    <div>
      <Typography.Paragraph strong style={{ marginBottom: 8 }}>给大家用哪个</Typography.Paragraph>
      <ModelChoices models={trial.models} chosen={chosen} tried={tried} onToggle={toggle} prices={page.prices} />
      {picked.map((m) => (
        <div key={m.name} style={{ marginTop: 12 }} data-tier={m.name}>
          <Typography.Text>{m.label}：</Typography.Text>
          <Radio.Group
            optionType="button"
            size="small"
            value={tierOf(m)}
            onChange={(e) => setTiers((t) => ({ ...t, [m.name]: e.target.value }))}
            options={tierOptions(m)}
          />
          <div>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {tierHint(tierOf(m))}{tierOf(m) !== "none" && `，${priceOf(m.replyMicro)}。`}
            </Typography.Text>
          </div>
        </div>
      ))}
      {error ? <Alert type="error" showIcon title={error} style={{ marginTop: 12 }} /> : null}
      <Flex gap={8} wrap justify="flex-end" style={{ marginTop: 16 }}>
        <Button disabled={!ready || !page.linked} loading={saving === "me"} onClick={() => save("me")} title={page.linked ? undefined : NO_LINK_FOR_ME}>
          先只给我自己试
        </Button>
        <Button type="primary" disabled={!ready || blocked} loading={saving === "all"} onClick={() => save("all")}>
          给大家用
        </Button>
      </Flex>
      <Typography.Paragraph type="secondary" style={{ marginTop: 8, textAlign: "right" }}>
        {recipientLine(trial.name)}
      </Typography.Paragraph>
      {[...new Set(notices.map((notice) => notice.line))].map((line) => (
        <Typography.Paragraph key={line} type="secondary" style={{ marginTop: 8, textAlign: "right" }}>{line}</Typography.Paragraph>
      ))}
      {!page.linked ? (
        <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 8, textAlign: "right" }}>
          {NO_LINK_FOR_ME}
        </Typography.Paragraph>
      ) : null}
    </div>
  );
}

/** 添加供应商 / 添加模型: a tile, the key (and 其他地址's address), 连接 — then its models to offer. */
export function AddVendorDrawer({ page, run, onClose, onDone, onOpenConnection }) {
  const api = useApi();
  const [vendor, setVendor] = useState(null);
  const [key, setKey] = useState("");
  const [address, setAddress] = useState("");
  const [state, setState] = useState({ phase: "form" });
  // One tile per vendor and host (a vendor with regions: one per region). A tile whose host is connected already — moved in from the
  // deployment too — opens that connection (another of its models offered), never a second one.
  const tiles = page.vendors;
  const connectedAt = (v) => (v.host === null ? undefined : page.connections.find((c) => c.host === v.host));
  const prefix = keyVendorOf(key.trim());
  const wrongVendor = prefix !== null && prefix.vendor !== vendor?.vendor ? prefix : null;
  const tileOf = (id) => page.vendors.find((v) => v.vendor === id);

  const connect = async () => {
    setState({ phase: "trying" });
    try {
      const r = await api.post("/api/admin/site/trials", { vendor: vendor.id, key: key.trim(), ...(vendor.id === "other" ? { address: address.trim() } : {}) });
      setState(r.ok ? { phase: "tried", trial: r.trial } : { phase: "form", error: trialLine(r) });
    } catch (err) {
      setState({ phase: "form", error: err?.line ?? String(err) });
    }
  };

  let body;
  if (vendor === null) {
    const mine = page.connections;
    body = (
      <div>
        {mine.length > 0 && onOpenConnection ? (
          <>
            <Typography.Paragraph strong style={{ marginBottom: 8 }}>已经接上的，直接挑模型</Typography.Paragraph>
            <Flex wrap gap={8} style={{ marginBottom: 16 }}>
              {mine.map((c) => (
                <Button key={c.id} onClick={() => onOpenConnection(c.id)} style={{ height: "auto", padding: "6px 12px", textAlign: "left" }}>
                  <div>{c.name}</div>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>密钥已经有了</Typography.Text>
                </Button>
              ))}
            </Flex>
          </>
        ) : null}
        <Typography.Paragraph strong style={{ marginBottom: 8 }}>选一家供应商</Typography.Paragraph>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(130px, 1fr))", gap: 8 }} data-testid="vendor-tiles">
          {tiles.map((v) => (
            <Button
              key={v.id}
              onClick={() => (connectedAt(v) && onOpenConnection ? onOpenConnection(connectedAt(v).id) : setVendor(v))}
              style={{ height: "auto", minHeight: 48, padding: "6px 10px", textAlign: "left", whiteSpace: "normal" }}
            >
              <div style={{ width: "100%" }}>
                <div>{v.name}</div>
                {connectedAt(v) ? (
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    已经接上，直接挑模型
                  </Typography.Text>
                ) : v.sub ? (
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {v.sub}
                  </Typography.Text>
                ) : null}
              </div>
            </Button>
          ))}
        </div>
      </div>
    );
  } else if (state.phase !== "tried") {
    body = (
      <div>
        <Descriptions
          column={1}
          size="small"
          items={vendor.id === "other" ? [] : [{ key: "host", label: "地址", children: <span>{vendor.host}<Typography.Text type="secondary" style={{ display: "block", fontSize: 12 }}>已经填好，来自 {vendor.name} 的官方文档。密钥只会发到这里。</Typography.Text></span> }]}
        />
        {vendor.id === "other" ? (
          <div style={{ marginBottom: 12 }}>
            <Typography.Text strong>地址</Typography.Text>
            <Input value={address} onChange={(e) => setAddress(e.target.value)} placeholder="https://" autoComplete="off" aria-label="地址" style={{ marginTop: 6 }} />
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>中转或你自己的机器；要以 https:// 开头。</Typography.Text>
          </div>
        ) : null}
        <div style={{ marginTop: 12 }}>
          <Typography.Text strong>密钥</Typography.Text>
          <Input.Password value={key} onChange={(e) => setKey(e.target.value)} placeholder="粘贴" autoComplete="off" aria-label="密钥" style={{ marginTop: 6 }} />
          {wrongVendor ? (
            <Alert
              type="error"
              showIcon
              style={{ marginTop: 8 }}
              title={`这是 ${wrongVendor.name} 的密钥，没有发出去。`}
              action={
                tileOf(wrongVendor.vendor) ? (
                  <Button size="small" onClick={() => setVendor(tileOf(wrongVendor.vendor))}>
                    改成接 {wrongVendor.name}
                  </Button>
                ) : null
              }
            />
          ) : (
            <Typography.Text type="secondary" style={{ display: "block", fontSize: 12 }}>加密保存，之后谁也看不到全文。</Typography.Text>
          )}
        </div>
        {state.error ? <Alert type="error" showIcon title={state.error} style={{ marginTop: 12 }} /> : null}
        <Flex justify="space-between" style={{ marginTop: 16 }}>
          <Button onClick={() => { setVendor(null); setState({ phase: "form" }); }}>换一家</Button>
          <Button type="primary" loading={state.phase === "trying"} disabled={key.trim().length < 8 || wrongVendor !== null || (vendor.id === "other" && address.trim() === "")} onClick={connect}>
            连接
          </Button>
        </Flex>
      </div>
    );
  } else {
    body = (
      <div>
        <ul style={{ paddingLeft: 18, marginTop: 0 }} data-testid="trial-steps">
          <li>密钥有效</li>
          <li>拿到模型列表，{state.trial.models.length} 个</li>
        </ul>
        <OfferModels trial={state.trial} page={page} run={run} onDone={onDone} />
      </div>
    );
  }
  return (
    <SiteDrawer title={vendor ? `接上 ${vendor.name}` : "添加供应商"} onClose={onClose}>
      {body}
    </SiteDrawer>
  );
}

/** A connection opened: its address and key (换一把), the models its vendor listed (offer another), 撤下 when none is on the list. */
export function ConnectionDrawer({ page, connection, run, onClose, onDone }) {
  const api = useApi();
  const { message } = AntApp.useApp();
  // (An address its key was not entered for: the key is asked for again, as a browser asks for a password.)
  const [rekey, setRekey] = useState(connection.keyNeeded === true);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  const [offer, setOffer] = useState(null);
  const labels = connection.models.map((id) => page.models.find((m) => m.id === id)?.label ?? id);
  // A route moved in from the deployment was read nothing: its vendor's list is read now with the key it has (a trial, nothing saved).
  const [read, setRead] = useState({ models: null, error: null });
  const needsRead = connection.listing.length === 0 && connection.keySource !== "none" && !connection.keyNeeded;
  useEffect(() => {
    if (!needsRead) return;
    let gone = false;
    setRead({ models: null, error: null });
    api
      .post("/api/admin/site/trials", { connection: connection.id })
      .then((t) => !gone && setRead(t.ok ? { models: t.trial.models.map((m) => ({ ...m, offered: (connection.offered ?? []).includes(m.name) })), error: null } : { models: [], error: trialLine(t) }))
      .catch((err) => !gone && setRead({ models: [], error: err?.line ?? String(err) }));
    return () => {
      gone = true;
    };
  }, [connection.id, connection.keyLast4, needsRead]);
  const listing = connection.listing.length > 0 ? connection.listing : (read.models ?? []);

  const changeKey = async () => {
    setBusy("key");
    setError(null);
    try {
      const t = await api.post("/api/admin/site/trials", { connection: connection.id, key: key.trim() });
      if (!t.ok) {
        setError(trialLine(t));
        return;
      }
      const r = await run("connection.key", { connection: connection.id, trialId: t.trial.id, expected: connection.revision });
      message.success(`新密钥通了，用到它的地方都在用新的了 · ${operationShort(r.receipt.operationId)}`);
      setKey("");
      setRekey(false);
      onDone(false);
    } catch (err) {
      setError(err?.line ?? String(err));
    } finally {
      setBusy(null);
    }
  };
  const openOffer = async (name) => {
    setBusy(`offer:${name}`);
    setError(null);
    try {
      const t = await api.post("/api/admin/site/trials", { connection: connection.id });
      if (!t.ok) setError(trialLine(t));
      else if (!t.trial.models.some((m) => m.name === name)) setError("这家现在的模型列表里没有它了");
      else setOffer({ ...t.trial, models: t.trial.models.filter((m) => m.name === name) });
    } catch (err) {
      setError(err?.line ?? String(err));
    } finally {
      setBusy(null);
    }
  };
  const retire = async () => {
    setBusy("retire");
    try {
      await run("connection.retire", { connection: connection.id, expected: page.version });
      message.success("已撤下");
      onDone(true);
    } catch (err) {
      setError(err?.line ?? String(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <SiteDrawer title={connection.name} onClose={onClose}>
      {offer ? (
        <OfferModels trial={offer} page={page} run={run} onDone={() => onDone(true)} />
      ) : (
        <div>
          <Descriptions
            column={1}
            size="small"
            bordered
            items={[
              { key: "host", label: "地址", children: connection.host },
              {
                key: "key",
                label: "密钥",
                children: (
                  <Space wrap>
                    <span>{connection.keyLast4 ? `····${connection.keyLast4}` : connection.keySource === "variable" ? "在部署配置里" : "没有"}</span>
                    {rekey ? null : (
                      <Button type="link" size="small" onClick={() => setRekey(true)} style={{ padding: 0 }}>
                        换一把
                      </Button>
                    )}
                  </Space>
                ),
              },
              { key: "use", label: "用在", children: labels.length > 0 ? labels.join("、") : "还没有用到" },
            ]}
          />
          {connection.keyNeeded ? <Alert type="warning" showIcon title={KEY_NEEDED} style={{ marginTop: 12 }} /> : null}
          {rekey ? (
            <div style={{ marginTop: 12 }}>
              <Input.Password value={key} onChange={(e) => setKey(e.target.value)} placeholder="粘贴新密钥" autoComplete="off" aria-label="新密钥" />
              <Typography.Text type="secondary" style={{ display: "block", fontSize: 12 }}>先真的问一句，通了才换。用到这把密钥的地方一起换。</Typography.Text>
              <Button type="primary" style={{ marginTop: 8 }} loading={busy === "key"} disabled={key.trim().length < 8} onClick={changeKey}>
                换上
              </Button>
            </div>
          ) : null}
          {error ? <Alert type="error" showIcon title={error} style={{ marginTop: 12 }} /> : null}
          {needsRead && read.models === null ? (
            <Typography.Paragraph type="secondary" style={{ marginTop: 20 }}>
              <Spin size="small" /> 正在读取这家的模型……
            </Typography.Paragraph>
          ) : null}
          {read.error ? <Alert type="warning" showIcon title={read.error} style={{ marginTop: 12 }} /> : null}
          {listing.length > 0 ? (
            <>
              <Typography.Paragraph strong style={{ margin: "20px 0 8px" }}>
                这家的模型
              </Typography.Paragraph>
              <Flex vertical gap={8}>
                {listing.map((m) => (
                  <Card key={m.name} size="small" styles={{ body: { padding: "8px 12px" } }}>
                    <Flex justify="space-between" align="center" gap={8}>
                      <div style={{ minWidth: 0 }}>
                        <Typography.Text strong>{m.label}</Typography.Text>
                        <div>
                          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                            {m.replyMicro === null ? priceUnknownLine(page.prices) : priceOf(m.replyMicro)}
                            {m.vision ? " · 能看图" : " · 看不了图"}
                          </Typography.Text>
                        </div>
                      </div>
                      {m.offered ? (
                        <Tag color="blue">在列表里</Tag>
                      ) : (
                        <Button size="small" disabled={!m.tiers?.length} loading={busy === `offer:${m.name}`} onClick={() => openOffer(m.name)}>
                          加上
                        </Button>
                      )}
                    </Flex>
                  </Card>
                ))}
              </Flex>
            </>
          ) : null}
          {connection.models.length === 0 && !connection.moved ? (
            <Button danger style={{ marginTop: 20 }} loading={busy === "retire"} onClick={retire}>
              撤下这家供应商
            </Button>
          ) : null}
        </div>
      )}
    </SiteDrawer>
  );
}

/** The page while the read is on its way, or failed. */
export function Loading({ query }) {
  if (query.isPending) return <Spin style={{ display: "block", marginTop: 64 }} />;
  return (
    <Alert
      type="warning"
      showIcon
      style={{ marginTop: 24 }}
      title={query.error?.line ?? "打不开，请稍后再试"}
      action={<Button onClick={() => query.refetch()}>重试</Button>}
    />
  );
}

export { AUDIENCES };
