import { useEffect, useMemo, useState } from "react";
import { Button, Layout, Menu, Result, Space, Spin, Typography } from "antd";
import { useQueryClient } from "@tanstack/react-query";
import { createApi, useApi } from "./kit/api.js";
import { AdminProviders, makeQueryClient } from "./kit/providers.jsx";
import { navigate, personIdOf, takeLinkToken, usePath } from "./kit/router.js";
import { SessionContext, signOut, signedOutLocally, useOperatorSession, useSession } from "./kit/session.js";
import { SignInScreen } from "./screens/SignIn.jsx";
import { EnrolScreen } from "./screens/Enrol.jsx";
import { SetupPasswordScreen } from "./screens/SetupPassword.jsx";
import { InvitesScreen } from "./screens/Invites.jsx";
import { LookupScreen } from "./screens/Lookup.jsx";
import { PersonScreen } from "./screens/Person.jsx";
import { LinkAccountScreen } from "./screens/LinkAccount.jsx";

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
];

function Shell({ linkToken }) {
  const path = usePath();
  const session = useOperatorSession();
  // The operator's sign-in address, in memory only: the step-up proof needs it again (the session read does not carry it).
  const [email, setEmail] = useState(null);
  const data = session.data;
  const context = useMemo(() => ({ ...(data ?? { state: "signedOut" }), permissions: data?.permissions ?? [], email, setEmail }), [data, email]);

  if (path === "/setup-password") return <SetupPasswordScreen token={linkToken} />;
  if (session.isPending) return <Spin fullscreen description="正在打开后台……" />;
  if (session.isError) {
    return <Result status="warning" title={session.error?.line ?? "打不开后台，请稍后再试"} extra={<Button onClick={() => session.refetch()}>重试</Button>} />;
  }
  return (
    <SessionContext.Provider value={context}>
      {data.state === "signedOut" ? <SignInScreen /> : data.state === "enrolment" ? <EnrolScreen /> : <SignedIn path={path} linkToken={linkToken} />}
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

  let screen;
  if (path === "/link-account") screen = <LinkAccountScreen token={linkToken} />;
  else if (personId) screen = <PersonScreen id={personId} />;
  else if (path === "/people" && permissions.includes("people.read")) screen = <LookupScreen />;
  else if (path === "/invites" && permissions.includes("invites.manage")) screen = <InvitesScreen />;
  else if (items.length > 0) screen = <Redirect to={items[0].key} />;
  else screen = <Result status="info" title="你的角色暂时没有可以使用的功能" />;

  return (
    <Layout style={{ minHeight: "100vh" }}>
      <Layout.Sider breakpoint="md" collapsedWidth={0} theme="light">
        <Typography.Title level={5} style={{ padding: "16px 24px", margin: 0 }}>Haiyo 运营后台</Typography.Title>
        <Menu mode="inline" selectedKeys={[selected]} items={items.map(({ key, label }) => ({ key, label }))} onClick={({ key }) => navigate(key)} />
      </Layout.Sider>
      <Layout>
        <Layout.Header style={{ background: "transparent", display: "flex", justifyContent: "flex-end", alignItems: "center" }}>
          <Space>
            <Typography.Text>{session.name}</Typography.Text>
            <Button onClick={() => signOut(api, queryClient)}>退出登录</Button>
          </Space>
        </Layout.Header>
        <Layout.Content style={{ padding: "0 24px 24px" }}>{screen}</Layout.Content>
      </Layout>
    </Layout>
  );
}

function Redirect({ to }) {
  useEffect(() => navigate(to, { replace: true }), [to]);
  return null;
}
