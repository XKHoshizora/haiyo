import { useMounted } from "../ui/lifecycle.js";
import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { PRODUCT_NAME, titled } from "../brand.js";
import { BrandMark, Btn, Field, Notice, TextLink, focusInvalid } from "../ui/primitives.jsx";
import { fieldOf, messageFor, needsRegistration, verifyMessage } from "./errors.js";
import { clearResetToken, hideInvitation, navigate, takeResetToken, takeReturn, useInvitation } from "./router.js";
import { useSignOut } from "./useSignOut.jsx";
import * as rules from "./validation.js";
import { DELETION_WITHDRAWN, undoDeletionText } from "./deletion.js";
import { AuthPage } from "../ui/AuthPage.jsx";
import { LegalLink, LegalLinks } from "../legal/LegalLinks.jsx";
import { LEGAL_CHANGES, LEGAL_VERSIONS } from "../legal/versions.js";
import { Eye, EyeOff } from "../icons.js";

/** `go`: what a plain press does instead of opening `to`, where the address is `to` already. */
function Link({ to, children, primary = false, go = () => navigate(to) }) {
  const onClick = (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    go();
  };
  // The one prominent link of a page is a button, as wide as a form's own; the others are the shared text link.
  return primary ? (
    <a className="btn btn-primary auth-submit" href={to} onClick={onClick}>
      {children}
    </a>
  ) : (
    <TextLink href={to} onClick={onClick}>
      {children}
    </TextLink>
  );
}

export function AuthCard({ title, lead, children, footer }) {
  const titleId = useId();
  // The tab's title is the screen's (brand.js `titled`, as the signed-in pages' in state/pageTitle.js).
  useEffect(() => {
    document.title = titled(title);
  }, [title]);
  return (
    <AuthPage>
      <section className="auth-card" aria-labelledby={titleId}>
        <header className="auth-head">
          <BrandMark size={44} />
          <h1 id={titleId}>{title}</h1>
          {lead && <p className="muted">{lead}</p>}
        </header>
        {children}
        {footer && <footer className="auth-foot">{footer}</footer>}
        <LegalLinks />
      </section>
    </AuthPage>
  );
}

/**
 * Values, inline errors, a busy flag and a form-level error. `submit(values)` runs once the rules pass;
 * a thrown ApiError is shown on its field (focused) or on the form. Nothing the user typed is ever logged.
 */
function useAuthForm({ initial, rules: fieldRules, submit, noMail = false }) {
  const [values, setValues] = useState(initial);
  const [errors, setErrors] = useState({});
  const [formError, setFormError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [focusRequest, setFocusRequest] = useState(0);
  const formRef = useRef(null);
  const alive = useMounted();

  // Focus the first invalid field once the errors it depends on are on screen.
  useEffect(() => {
    if (focusRequest) focusInvalid(formRef.current);
  }, [focusRequest]);

  const set = (name, value) => {
    setValues((v) => ({ ...v, [name]: value }));
    setErrors((current) => (current[name] ? { ...current, [name]: undefined } : current));
  };
  /** Puts `value` in a box nobody has typed in yet. */
  const fill = useCallback((name, value) => setValues((v) => (v[name] === "" ? { ...v, [name]: value } : v)), []);
  const bind = (name) => ({ name, value: values[name], onChange: (e) => set(name, e.target.value) });
  /** A checkbox's props (its value is true or false). */
  const bindCheck = (name) => ({ name, checked: values[name] === true, onChange: (e) => set(name, e.target.checked) });

  const onSubmit = async (e) => {
    e.preventDefault();
    if (busy) return;
    const found = rules.validate(values, fieldRules);
    setFormError(null);
    setErrors(found);
    if (Object.keys(found).length) {
      setFocusRequest((n) => n + 1);
      return;
    }
    setBusy(true);
    try {
      await submit(values);
    } catch (err) {
      if (!alive.current) return;
      const code = err?.code;
      const field = fieldOf(code);
      if (field && field in values) {
        setErrors({ [field]: messageFor(code, noMail) });
        setFocusRequest((n) => n + 1);
      } else {
        setFormError(messageFor(code, noMail, err));
      }
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  return { values, errors, formError, busy, set, fill, bind, bindCheck, onSubmit, formRef };
}

/**
 * A password's box with an eye: what was typed can be looked at instead of typed twice. Hidden again as it is sent, so that the browser
 * keeps it as a password and never offers it as text typed before. (`id` and `aria-*` come from `Field`.)
 */
function PasswordInput(props) {
  const [shown, setShown] = useState(false);
  const box = useRef(null);
  useEffect(() => {
    const { form } = box.current;
    const hide = () => setShown(false);
    form?.addEventListener("submit", hide);
    return () => form?.removeEventListener("submit", hide);
  }, []);
  const Icon = shown ? EyeOff : Eye;
  return (
    <span className="password-input">
      <input {...props} ref={box} type={shown ? "text" : "password"} autoCapitalize="none" autoCorrect="off" spellCheck={false} />
      <button type="button" className="icon-btn" aria-label={shown ? "隐藏密码" : "显示密码"} onClick={() => setShown((was) => !was)}>
        <Icon size={18} aria-hidden="true" />
      </button>
    </span>
  );
}

/** A checkbox with its sentence, and under it what is wrong (or a hint), as `Field` does for a text box. */
function CheckField({ error, hint, children, ...input }) {
  const id = useId();
  return (
    <div className={`field check-field ${error ? "field-error" : ""}`}>
      <label className="check" htmlFor={id}>
        <input id={id} type="checkbox" aria-invalid={error ? true : undefined} aria-describedby={error || hint ? `${id}-help` : undefined} {...input} />
        <span>{children}</span>
      </label>
      {error ? <p id={`${id}-help`} className="field-msg" role="alert">{error}</p> : hint ? <p id={`${id}-help`} className="field-hint">{hint}</p> : null}
    </div>
  );
}

/**
 * What a person confirms before using the app, at registration and when the documents get a new version (the same words
 * both times): that they are 18 or older (self-declared; no date of birth), and that they accept the terms and the privacy
 * policy. The service records it with the versions shown (app/service/src/legal.ts).
 */
const ACCEPTANCE_RULES = {
  adult: (v) => (v === true ? "" : "请确认你已年满 18 岁"),
  agree: (v) => (v === true ? "" : "请先阅读并同意服务条款和隐私政策"),
};
const ACCEPTANCE_INITIAL = { adult: false, agree: false };
/**
 * Beside the agreement, before its box is ticked: that what people say to Agents goes to AI model providers, and where the policy says
 * who they are (App Review 5.1.2(i): personal data shared with third-party AI is disclosed, then explicitly permitted — the box is that
 * permission). The policy's own words, shorter.
 */
export const AI_DISCLOSURE = "你发给 Agent 的内容，以及你在有 Agent 的群里说的话，会交给 AI 模型服务商来生成回复；交给谁、保存多久，见隐私政策。";
/** What is sent once both are ticked. */
const acceptance = () => ({ termsVersion: LEGAL_VERSIONS.terms, privacyVersion: LEGAL_VERSIONS.privacy, adult: true });

function AcceptanceChecks({ form }) {
  return (
    <>
      <CheckField error={form.errors.adult} hint={`${PRODUCT_NAME} 只给 18 岁以上的人使用。`} {...form.bindCheck("adult")}>
        我已年满 18 岁
      </CheckField>
      <CheckField error={form.errors.agree} hint={AI_DISCLOSURE} {...form.bindCheck("agree")}>
        我已阅读并同意《<LegalLink doc="terms" />》和《<LegalLink doc="privacy" />》
      </CheckField>
    </>
  );
}

/**
 * What the pages that would say "we sent you a mail" say on a site that sends none (`GET /api/site`): after registering the
 * administrator gives a verification link, after a reset request a reset link.
 */
export const NO_MAIL = { verify: "这个站点不发送邮件。新账号请向管理员索取验证链接。", reset: "这个站点不发送邮件。如已注册，请向管理员索取重置链接。" };

/**
 * What a page shown before sign-in needs of the site's setup (`GET /api/site`, asked once per page): `mailDelivered` (false on
 * a site that only keeps mail in its outbox) and `termsRequired` (whether registration asks for the terms, `LEGAL.required`),
 * each null while not known, or when it could not be asked (the page then does what it does without it).
 */
function useSite(api) {
  const asks = typeof api?.getSite === "function";
  const [site, setSite] = useState({ mailDelivered: null, termsRequired: null });
  useEffect(() => {
    let alive = true;
    if (!asks) return undefined;
    const said = (value) => (typeof value === "boolean" ? value : null);
    api.getSite().then(
      (s) => alive && setSite({ mailDelivered: said(s?.mailDelivered), termsRequired: said(s?.termsRequired) }),
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [api, asks]);
  return site;
}

/** Whether this site really sends mail (`useSite`): null while not known, or when it could not be asked. */
const useMailDelivered = (api) => useSite(api).mailDelivered;

function FormBody({ form, submitLabel, children }) {
  return (
    <form className="auth-form" onSubmit={form.onSubmit} ref={form.formRef} noValidate>
      {form.formError && <Notice tone="warn">{form.formError}</Notice>}
      {children}
      <Btn type="submit" variant="primary" className="auth-submit" disabled={form.busy}>
        {form.busy ? "请稍候…" : submitLabel}
      </Btn>
    </form>
  );
}

/** `verified`: the page a verification link ends at in a browser that did not register, with the address it was for (`email`) in the box. */
export function SignIn({ api, onSignedIn, expired, deletion, verified = false, email: known = "" }) {
  const mailDelivered = useMailDelivered(api);
  // 请重新登录 is for whoever has not tried yet: after that, what came of it is all there is to say (a stopped account cannot sign in again).
  const [tried, setTried] = useState(false);
  const form = useAuthForm({
    noMail: mailDelivered === false,
    initial: { email: known, password: "" },
    rules: { email: rules.email, password: rules.currentPassword },
    submit: async ({ email, password }) => {
      setTried(true);
      // callbackURL: where the verification mail resent after a correct password lands.
      const answer = await api.signIn({ email: email.trim(), password, callbackURL: "/verify" });
      const me = await api.getMe();
      onSignedIn(me, answer?.deletionWithdrawn === true ? DELETION_WITHDRAWN : null);
      navigate(takeReturn() ?? "/", { replace: true }); // (a page of the app that was asked for signed out comes first)
    },
  });
  return (
    <AuthCard
      title={`登录 ${PRODUCT_NAME}`}
      footer={
        <>
          <Link to="/forgot">忘记密码</Link>
          <Link to="/register">注册新账号</Link>
        </>
      }
    >
      {deletion?.unknown ? (
        <Notice tone="pause">无法确认删除申请是否成功，请查看邮件。如果已申请删除，14 天内登录会取消删除。</Notice>
      ) : deletion ? (
        <Notice>已申请删除账号，所有设备都已退出登录。{undoDeletionText(deletion.finalAt)}</Notice>
      ) : verified ? (
        <Notice tone="ok">邮箱已验证，现在可以登录了。</Notice>
      ) : expired && !tried && <Notice tone="pause">登录已失效，请重新登录。</Notice>}
      <FormBody form={form} submitLabel="登录">
        <Field label="邮箱" error={form.errors.email}>
          <input type="email" autoComplete="email" inputMode="email" autoCapitalize="none" spellCheck={false} {...form.bind("email")} />
        </Field>
        <Field label="密码" error={form.errors.password}>
          <PasswordInput autoComplete="current-password" {...form.bind("password")} />
        </Field>
      </FormBody>
    </AuthCard>
  );
}

export function Register({ api, signedIn }) {
  /** What the registration was taken with, once it was: `{to, code}`. */
  const [sent, setSent] = useState(null);
  /** The address the registration before went to, which was wrong: the next one takes its place at the service (`replaces`). */
  const [wrong, setWrong] = useState(null);
  const site = useSite(api);
  const mailDelivered = site.mailDelivered;
  // The service decides whether the two boxes are asked (`LEGAL.required`). The page shows them once it knows: the site said
  // so (`GET /api/site` `termsRequired`), or a registration sent without them was refused for it (400 `terms_required`: what
  // was typed stays, the boxes appear, the person sends again). Until then none: not while the answer takes, nor when it
  // cannot be had (a site that does not ask then asks nobody).
  const [refusedWithout, setRefusedWithout] = useState(false);
  const asksTerms = site.termsRequired === true || refusedWithout;
  // Opened from an invitation's link: its code is sent as it is and not asked for — until the service refuses it, when the field is what
  // says so and takes another. A new link opened here starts over with its own.
  const invitation = useInvitation();
  const [refusedCode, setRefusedCode] = useState("");
  const asksCode = !invitation || refusedCode === invitation;
  const form = useAuthForm({
    initial: { inviteCode: invitation, email: "", password: "", displayName: "", handle: "", ...ACCEPTANCE_INITIAL },
    rules: { inviteCode: rules.inviteCode, email: rules.email, password: rules.newPassword, displayName: rules.displayName, handle: rules.handle, ...(asksTerms ? ACCEPTANCE_RULES : {}) },
    submit: async (v) => {
      const [code, to] = [v.inviteCode.trim(), v.email.trim()];
      try {
        await api.register({ inviteCode: code, email: to, password: v.password, displayName: v.displayName.trim(), handle: v.handle, ...(asksTerms ? acceptance() : {}), ...(wrong ? { replaces: wrong } : {}) });
      } catch (err) {
        if (err?.code === "terms_required") setRefusedWithout(true);
        if (err?.code === "invalid_invite") setRefusedCode(invitation);
        throw err;
      }
      setSent({ to, code });
    },
  });
  const setField = form.set;
  useEffect(() => {
    if (invitation) setField("inviteCode", invitation);
  }, [invitation]);
  // (Once the page says so, not before: the form must not ask for a code in between.)
  useEffect(() => {
    if (sent) hideInvitation(sent.code);
  }, [sent]);
  const editAddress = () => {
    form.set("password", ""); // (Everything else is as it was typed.)
    setWrong(sent.to);
    setSent(null);
  };
  useLayoutEffect(() => {
    if (wrong && !sent) form.formRef.current.elements.email.focus();
  }, [wrong, sent]);

  if (sent) {
    // Registration answers alike for new and existing accounts, including when no mail was queued.
    const footer = (
      <>
        {signedIn ? <Link to="/">进入应用</Link> : <Link to="/signin">去登录</Link>}
        <Link to="/forgot">忘记密码</Link>
      </>
    );
    return (
      <AuthCard title={mailDelivered === false ? "验证邮箱" : "请查收邮箱"} footer={footer}>
        {mailDelivered === false ? (
          <Notice>{NO_MAIL.verify}</Notice>
        ) : (
          <Notice>新账号请到 {sent.to} 查收验证邮件，点击链接完成验证。没收到？先看看垃圾邮件；还是没有，就登录一次申请新链接。</Notice>
        )}
        <Btn className="auth-submit" onClick={editAddress}>邮箱写错了？改一下</Btn>
        <p className="muted">已经注册过？直接登录就行。</p>
      </AuthCard>
    );
  }
  return (
    <AuthCard title="注册账号" lead={invitation ? "你收到了邀请，填好下面几项就能注册。" : "需要邀请码才能注册。"} footer={signedIn ? <Link to="/">进入应用</Link> : <Link to="/signin">已有账号？去登录</Link>}>
      <FormBody form={form} submitLabel="注册">
        {asksCode && (
          <Field label="邀请码" error={form.errors.inviteCode}>
            <input type="text" autoComplete="off" autoCapitalize="none" spellCheck={false} {...form.bind("inviteCode")} />
          </Field>
        )}
        <Field label="邮箱" error={form.errors.email}>
          <input type="email" autoComplete="email" inputMode="email" autoCapitalize="none" spellCheck={false} {...form.bind("email")} />
        </Field>
        <Field label="密码" hint="至少 10 位" error={form.errors.password}>
          <PasswordInput autoComplete="new-password" {...form.bind("password")} />
        </Field>
        <Field label="昵称" hint="别人看到的名字，最多 40 个字" error={form.errors.displayName}>
          <input type="text" autoComplete="nickname" {...form.bind("displayName")} />
        </Field>
        <Field label="账号名" hint="3 到 24 位小写字母、数字或下划线，别人用它找到你" error={form.errors.handle}>
          <input type="text" autoComplete="off" autoCapitalize="none" spellCheck={false} {...form.bind("handle")} />
        </Field>
        {asksTerms && <AcceptanceChecks form={form} />}
      </FormBody>
    </AuthCard>
  );
}

/** A link that verified nothing (one that did ends at the sign-in, or in the app). Keep only the service's outcome across a refresh, never the link's token. */
export function Verify({ api, error, signedIn }) {
  const mailDelivered = useMailDelivered(api);
  // (Before the page is shown: a link of it pressed at once would otherwise be taken back by this.)
  useLayoutEffect(() => {
    navigate(error ? `/verify?error=${error}` : "/verify", { replace: true });
  }, [error]);
  const next = signedIn ? <Link to="/">进入应用</Link> : <Link to="/signin" primary>去登录</Link>;
  // (An account whose link ran out is soon taken away: then only registering again helps. Which of the two it is, signing in tells.)
  const orAgain = error === "TOKEN_EXPIRED" && !signedIn && mailDelivered !== false;
  if (error) {
    return (
      <AuthCard title="邮箱没有验证成功" footer={needsRegistration(error) ? <Link to="/register" primary>重新注册</Link> : <>{next}{orAgain && <Link to="/register">重新注册</Link>}</>}>
        <Notice tone="warn">{verifyMessage(error, mailDelivered === false)}</Notice>
      </AuthCard>
    );
  }
  return (
    <AuthCard title="邮箱验证" footer={next}>
      <Notice>请登录查看验证结果。</Notice>
    </AuthCard>
  );
}

/**
 * The way to a new password, by a link in a mail: 忘记密码, and 修改密码 for whoever is signed in, their address in the box already — read as
 * the page opens: it may have been changed since they signed in, here or on another device.
 */
export function Forgot({ api, signedIn }) {
  const [sent, setSent] = useState(false);
  const mailDelivered = useMailDelivered(api);
  const form = useAuthForm({
    initial: { email: "" },
    rules: { email: rules.email },
    submit: async ({ email }) => {
      await api.requestPasswordReset({ email: email.trim() });
      setSent(true);
    },
  });
  const { fill } = form;
  useEffect(() => {
    if (signedIn) api.getMe().then((me) => fill("email", me?.email ?? ""), () => {});
  }, [api, signedIn, fill]);
  const footer = signedIn ? <Link to="/">进入应用</Link> : <Link to="/signin">回到登录</Link>;
  if (sent) {
    return (
      <AuthCard title={mailDelivered ? "请查收邮箱" : "重置密码"} footer={footer}>
        <Notice>
          {mailDelivered === false
            ? NO_MAIL.reset
            : mailDelivered
              ? "如已注册，请查看最近的重置邮件。链接 1 小时内有效。没收到？先看看垃圾邮件；还是没有，请 1 小时后再申请。"
              : // (The site could not be asked whether it sends mail: neither way is promised, both are named.)
                "如已注册，请到邮箱里找重置邮件，链接 1 小时内有效。没有收到，请向管理员索取重置链接。"}
        </Notice>
      </AuthCard>
    );
  }
  return (
    <AuthCard
      title={signedIn ? "修改密码" : "忘记密码"}
      lead={mailDelivered === false ? "输入登录用的邮箱。这个站点不发送邮件，提交后请向管理员索取重置链接。" : signedIn && mailDelivered ? "设置新密码的链接会发到你的邮箱。" : "输入登录用的邮箱。"}
      footer={footer}
    >
      <FormBody form={form} submitLabel="发送重置邮件">
        <Field label="邮箱" error={form.errors.email}>
          <input type="email" autoComplete="email" inputMode="email" autoCapitalize="none" spellCheck={false} {...form.bind("email")} />
        </Field>
      </FormBody>
    </AuthCard>
  );
}

/**
 * The token was taken from the address (router.js `captureResetToken`) before this renders; this tab keeps it until it is used or refused, an hour at most.
 * `done`: what the reset answered, once it is done (`onDone`). The address is the sign-in's by then (AuthRoot.jsx), and 去登录 (`onSignIn`) shows its page.
 */
export function ResetPassword({ api, signedIn, done, onDone, onSignIn }) {
  const [token, setToken] = useState(takeResetToken);
  const form = useAuthForm({
    initial: { password: "" },
    rules: { password: rules.newPassword },
    submit: async ({ password }) => {
      try {
        const answer = await api.resetPassword({ newPassword: password, token });
        clearResetToken();
        onDone(answer);
      } catch (err) {
        if (err?.code !== "invalid_token") throw err;
        clearResetToken();
        setToken(null);
      }
    },
  });

  if (done) {
    return (
      <AuthCard title="密码已重置" footer={<Link to="/signin" go={onSignIn} primary>去登录</Link>}>
        <Notice tone="ok">密码已重置，请用新密码登录。{done.email ? `登录邮箱已换回 ${done.email}，请用它登录。` : null}{done.disconnected ? "之前连接的电脑和助手也已断开，登录后需要重新连接。" : null}</Notice>
      </AuthCard>
    );
  }
  if (!token) {
    return (
      <AuthCard title="重置密码" footer={<><Link to="/forgot" primary>重新申请</Link>{signedIn ? <Link to="/">进入应用</Link> : <Link to="/signin">去登录</Link>}</>}>
        <Notice tone="warn">{messageFor("invalid_token")}</Notice>
      </AuthCard>
    );
  }
  return (
    <AuthCard title="重置密码" lead="设置一个新密码。" footer={<Link to="/signin">回到登录</Link>}>
      <FormBody form={form} submitLabel="重置密码">
        <Field label="新密码" hint="至少 10 位" error={form.errors.password}>
          <PasswordInput autoComplete="new-password" {...form.bind("password")} />
        </Field>
      </FormBody>
    </AuthCard>
  );
}

/**
 * A signed-in account that has not accepted the documents in force (made before them, or they have a new version): asked once,
 * with the words of the registration, before the app opens. `onAccepted` opens it; `signOut` is the way out for whoever does
 * not accept, asked about as in the app (useSignOut.jsx; `unsent`).
 */
export function AcceptTerms({ api, onAccepted, signOut, unsent }) {
  const leaving = useSignOut({ signOut, unsent });
  const form = useAuthForm({
    initial: ACCEPTANCE_INITIAL,
    rules: ACCEPTANCE_RULES,
    submit: async () => {
      await api.acceptTerms(acceptance());
      onAccepted();
    },
  });
  return (
    <AuthCard
      title="请确认条款"
      lead={`服务条款和隐私政策有了新版本：${LEGAL_CHANGES}继续使用 ${PRODUCT_NAME} 之前，请确认下面两项。`}
      footer={<Btn variant="text" onClick={leaving.ask}>退出登录</Btn>}
    >
      <FormBody form={form} submitLabel="同意并继续">
        <AcceptanceChecks form={form} />
      </FormBody>
      {leaving.dialog}
    </AuthCard>
  );
}

export function Loading() {
  return (
    <AuthPage>
      <p className="muted" role="status">正在加载…</p>
    </AuthPage>
  );
}

export function LoadFailed({ onRetry }) {
  return (
    <AuthCard title="暂时连不上服务">
      <Notice tone="warn">{messageFor("network_error")}</Notice>
      <Btn variant="primary" className="auth-submit" onClick={onRetry}>重试</Btn>
    </AuthCard>
  );
}
