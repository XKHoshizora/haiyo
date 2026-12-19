import { useEffect, useMemo, useRef, useState } from "react";
import { Button, Drawer, Layout, Menu, Result, Space, Spin, Typography } from "antd";
import { useQueryClient } from "@tanstack/react-query";
import { createApi, useApi } from "./kit/api.js";
import { useNarrow } from "./kit/narrow.js";
import { AdminProviders, makeQueryClient } from "./kit/providers.jsx";
import { navigate, personIdOf, takeLinkToken, usePath } from "./kit/router.js";
import { SessionContext, signOut, signedOutLocally, useOperatorSession, useSession } from "./kit/session.js";
import { SignInScreen } from "./screens/SignIn.jsx";
import { EnrolScreen } from "./screens/Enrol.jsx";
import { SetupPasswordScreen } from "./screens/SetupPassword.jsx";
import { OperatorsScreen } from "./screens/Operators.jsx";
import { InvitesScreen } from "./screens/Invites.jsx";
import { LookupScreen } from "./screens/Lookup.jsx";
import { PersonScreen } from "./screens/Person.jsx";
import { ReportsScreen } from "./screens/Reports.jsx";
import { LinkAccountScreen } from "./screens/LinkAccount.jsx";
import { ServicesScreen } from "./screens/Services.jsx";
import { ModelsScreen } from "./screens/Models.jsx";
import { VendorsScreen } from "./screens/Vendors.jsx";
import { SiteNumbersScreen } from "./screens/SiteNumbers.jsx";

/** The admin app: its providers around the shell. `fetchImpl` is the browser's fetch, or a test's fake. */
export function AdminApp({ fetchImpl }) {
  const [queryClient] = useState(makeQueryClient);
  const [api] = useState(() => createApi({ fetchImpl, onSignedOut: () => signedOutLocally(queryClient) }));
  // A one-time link's token, read once at start and taken out of the address bar (kit/router.js).
  const [linkToken] = useState(() => (["/setup-password", "/link-account"].includes(window.location.pathname) ? takeLinkToken() : null));
  return (
    <AdminProviders api={api} queryClient={queryClient}>
      <Shell linkToken={linkToken} />
    </AdminProviders>
  );
}

const MENU = [
  { key: "/invites", label: "邀请码", permission: "invites.manage" },
  { key: "/people", label: "找人", permission: "people.read" },
  { key: "/reports", label: "举报", permission: "reports.read" },
  { key: "/models", label: "模型与功能", permission: "site.models" },
  { key: "/vendors", label: "供应商", permission: "site.models" },
  { key: "/services", label: "外部服务", permission: "site.secrets" },
  { key: "/site-numbers", label: "每日额度", permission: "site.numbers" },
  { key: "/operators", label: "管理员", permission: "operators.manage" },
];

function Shell({ linkToken }) {
  const path = usePath();
  const session = useOperatorSession();
  // SignInScreen reuses the accepted address if a challenge expires or the operator signs out with device storage unavailable.
  const [email, setEmail] = useState(null);
  // A password was just set from a setup link in this tab: `{email}` — the account's address when the service's answer named it, else
  // null — so the sign-in screen can fill it in, or say which address to use (in memory only).
  const [setup, setSetup] = useState(null);
  const data = session.data;
  const context = useMemo(() => ({ ...(data ?? { state: "signedOut" }), permissions: data?.permissions ?? [] }), [data]);

  if (path === "/setup-password") return <SetupPasswordScreen token={linkToken} onDone={(address) => setSetup({ email: address })} />;
  if (session.isPending) return <Spin fullscreen description="正在打开后台……" />;
  if (session.isError) {
    return <Result status="warning" title={session.error?.line ?? "打不开后台，请稍后再试"} extra={<Button onClick={() => session.refetch()}>重试</Button>} />;
  }
  return (
    <SessionContext.Provider value={context}>
      {data.state === "signedOut" ? <SignInScreen setup={setup} lastEmail={email} onPasswordAccepted={setEmail} /> : data.state === "enrolment" ? <EnrolScreen /> : <SignedIn path={path} linkToken={linkToken} />}
    </SessionContext.Provider>
  );
}

function SignedIn({ path, linkToken }) {
  const api = useApi();
  const queryClient = useQueryClient();
  const session = useSession();
  const permissions = session.permissions;
  const items = MENU.filter((m) => permissions.includes(m.permission));
  const personId = personIdOf(path);
  const selected = personId ? "/people" : path;

  // A phone's width (kit/narrow.js): the menu opens as a drawer from a 「菜单」 button, so it never sits beside the page or over its
  // title; from `md` up it is the side column.
  const narrow = useNarrow();
  const [menuOpen, setMenuOpen] = useState(false);

  let screen;
  if (path === "/link-account") screen = <LinkAccountScreen token={linkToken} allowed={permissions.includes("points.grant")} />;
  else if (personId && permissions.includes("people.read")) screen = <PersonScreen key={personId} id={personId} />;
  else if (path === "/people" && permissions.includes("people.read")) screen = <LookupScreen />;
  else if (path === "/reports" && permissions.includes("reports.read")) screen = <ReportsScreen />;
  else if (path === "/operators" && permissions.includes("operators.manage")) screen = <OperatorsScreen />;
  else if (path === "/invites" && permissions.includes("invites.manage")) screen = <InvitesScreen />;
  else if (path === "/services" && permissions.includes("site.secrets")) screen = <ServicesScreen />;
  else if (path === "/models" && permissions.includes("site.models")) screen = <ModelsScreen />;
  else if (path === "/vendors" && permissions.includes("site.models")) screen = <VendorsScreen />;
  // (站点模型's old address: its page is 模型与功能 now.)
  else if (path === "/site-models" && permissions.includes("site.models")) screen = <Redirect to="/models" />;
  else if (path === "/site-numbers" && permissions.includes("site.numbers")) screen = <SiteNumbersScreen />;
  else if (items.length > 0) screen = <Redirect to={items[0].key} />;
  else screen = <Result status="info" title="你的角色暂时没有可以使用的功能" />;

  const menu = (
    <Menu
      mode="inline"
      selectedKeys={[selected]}
      items={items.map(({ key, label }) => ({ key, label }))}
      onClick={({ key }) => {
        setMenuOpen(false);
        navigate(key);
      }}
      style={{ borderInlineEnd: "none" }}
    />
  );
  const gutter = narrow ? 16 : 24;
  // The shell fills the viewport and never scrolls itself: the side menu and the top bar stay where they are, and only the page's own
  // area scrolls (`overflow: auto`). Another screen starts at its top.
  const page = useRef(null);
  useEffect(() => {
    if (page.current) page.current.scrollTop = 0;
  }, [path]);
  return (
    <Layout data-testid="shell" style={{ height: "100dvh", overflow: "hidden" }}>
      {narrow ? null : (
        <Layout.Sider theme="light" style={{ overflow: "auto" }}>
          <Typography.Title level={5} style={{ padding: "16px 24px", margin: 0 }}>Haiyo 运营后台</Typography.Title>
          {menu}
        </Layout.Sider>
      )}
      <Layout style={{ minWidth: 0, minHeight: 0 }}>
        <Layout.Header style={{ background: "transparent", display: "flex", justifyContent: "space-between", alignItems: "center", paddingInline: gutter, flex: "none" }}>
          {narrow && items.length > 0 ? <Button onClick={() => setMenuOpen(true)}>菜单</Button> : <span />}
          <Space>
            <Typography.Text>{session.name}</Typography.Text>
            <Button onClick={() => signOut(api, queryClient)}>退出登录</Button>
          </Space>
        </Layout.Header>
        <Layout.Content ref={page} data-testid="page" style={{ padding: `0 ${gutter}px ${gutter}px`, overflow: "auto", minHeight: 0 }}>
          {screen}
        </Layout.Content>
      </Layout>
      {narrow ? (
        <Drawer title="Haiyo 运营后台" placement="left" size={240} open={menuOpen} onClose={() => setMenuOpen(false)} styles={{ body: { padding: 0 } }}>
          {menu}
        </Drawer>
      ) : null}
    </Layout>
  );
}

function Redirect({ to }) {
  useEffect(() => navigate(to, { replace: true }), [to]);
  return null;
}
