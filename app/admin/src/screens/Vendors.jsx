import { useState } from "react";
import { App as AntApp, Button, Flex, Tag, Typography } from "antd";
import { newOperationId, useApi } from "../kit/api.js";
import { VENDORS_LINE, operationShort } from "../kit/copy.js";
import { DataTable } from "../kit/DataTable.jsx";
import { AddVendorDrawer, ConnectionDrawer, Loading, useReread, useSite } from "./SiteParts.jsx";

/**
 * 供应商 (docs/design/2026-12-16-admin-models-and-services.md, slice 1): the vendors the site buys models from — each with where its key
 * is used and its last four characters — and the deployment's own routes not moved in yet (来自部署配置, 搬进后台: nothing typed, nothing
 * called, the list the same). 添加供应商 connects one (its key pasted once, tried at once); 打开 shows its address and key (换一把), its
 * models (加上 another), and 撤下 when none is on the list. The owner's (`site.secrets`; the page reads with `site.models`).
 */

export function VendorsScreen() {
  const site = useSite();
  const reread = useReread();
  const api = useApi();
  const run = (name, input) => api.command(name, { operationId: newOperationId(), input, reasonCategory: "other" });
  const { message } = AntApp.useApp();
  const [drawer, setDrawer] = useState(null);
  const [moving, setMoving] = useState(null);
  if (!site.data) return <Loading query={site} />;
  const page = site.data;
  const close = () => setDrawer(null);
  const done = () => {
    setDrawer(null);
    void reread();
  };
  const labelOf = (id) => page.models.find((m) => m.id === id)?.label ?? id;
  const moveIn = async (token) => {
    setMoving(token);
    try {
      const r = await run("connection.moveIn", { route: token, expected: page.version });
      message.success(`已搬进后台，什么都没有变 · ${operationShort(r.receipt.operationId)}`);
    } catch (err) {
      message.error(err?.line ?? String(err));
    } finally {
      setMoving(null);
      void reread();
    }
  };
  const keyText = (row) =>
    row.keyNeeded ? "地址变了，请重新填写" : row.keyLast4 ? `····${row.keyLast4}` : row.keySource === "variable" ? "在部署配置里" : row.keySource === "unreadable" ? "打不开，请换一把" : "没有";
  const rows = [
    ...page.connections.map((c) => ({ key: c.id, kind: "connection", name: c.name, host: c.host, use: c.models.map(labelOf), keyText: keyText(c), moved: c.moved })),
    ...page.routes.map((r) => ({ key: r.token, kind: "route", name: r.host, host: r.host, use: r.models.map(labelOf), keyText: keyText(r), moved: false })),
  ];
  const columns = [
    {
      title: "供应商",
      key: "name",
      render: (_, r) => (
        <div>
          <Typography.Text strong>{r.name}</Typography.Text>
          {r.kind === "route" ? <Tag style={{ marginLeft: 6 }}>来自部署配置</Tag> : null}
          <div>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {r.host}
            </Typography.Text>
          </div>
        </div>
      ),
    },
    { title: "用在", key: "use", render: (_, r) => (r.use.length > 0 ? `聊天：${r.use.join("、")}` : "还没有用到") },
    { title: "密钥", key: "keyText", render: (_, r) => r.keyText },
    {
      title: "",
      key: "act",
      render: (_, r) =>
        r.kind === "connection" ? (
          <Button size="small" onClick={() => setDrawer({ kind: "connection", id: r.key })}>
            打开
          </Button>
        ) : (
          <Button size="small" loading={moving === r.key} onClick={() => moveIn(r.key)}>
            搬进后台
          </Button>
        ),
    },
  ];
  const connection = drawer?.kind === "connection" ? page.connections.find((c) => c.id === drawer.id) : null;
  return (
    <div>
      <Flex align="center" justify="space-between" wrap gap={8} style={{ margin: "16px 0 8px" }}>
        <Typography.Title level={4} style={{ margin: 0 }}>
          供应商
        </Typography.Title>
        <Button type="primary" onClick={() => setDrawer({ kind: "add" })}>
          添加供应商
        </Button>
      </Flex>
      <Typography.Paragraph type="secondary">{VENDORS_LINE}</Typography.Paragraph>
      <DataTable rowKey="key" columns={columns} dataSource={rows} pagination={false} locale={{ emptyText: "还没有供应商。点「添加供应商」，粘贴一把密钥" }} />
      {drawer?.kind === "add" ? <AddVendorDrawer page={page} run={run} onClose={close} onDone={done} onOpenConnection={(id) => setDrawer({ kind: "connection", id })} /> : null}
      {connection ? <ConnectionDrawer page={page} connection={connection} run={run} onClose={close} onDone={(closeIt) => (closeIt ? done() : void reread())} /> : null}
    </div>
  );
}
