import React, { createContext, lazy, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import * as routes from "../api/routes.js";
import { bumpSessionEpoch, setAccount, setAccountChangedHandler, setTermsRequiredHandler, setUnauthenticatedHandler } from "../api/http.js";
import { createDataLayer } from "../data/store.jsx";
import { ChunkBoundary } from "../ui/ChunkBoundary.jsx";
import { AcceptTerms, Forgot, Loading, LoadFailed, Register, ResetPassword, SignIn, Verify } from "./screens.jsx";
import { draftsOf, forgetDrafts } from "../data/drafts.js";
import { captureResetToken, decide, navigate, parseRoute, rememberReturn, takeReturn, takeVerifiedEmail, useLocation } from "./router.js";
import { pushSessionEnded, registerPush, unregisterPush } from "../shell/push.js";
import { startsInBackground, useOpenWhileSignedOut, useShellSession } from "../shell/useShell.js";
import { unregisterWebPush, webPushSessionEnded, webPushSignedIn } from "../shell/webPush.js";

// The terms, the privacy policy and the contact page (src/legal/): a chunk of their own, loaded only when one is opened.
const LegalPage = lazy(() => import("../legal/LegalPage.jsx"));
// An assistant in a vendor's cloud asks to connect: a chunk of its own too, opened by the assistant's sign-in and by nothing here.
const ConnectPage = lazy(() => import("./ConnectPage.jsx").then((m) => ({ default: m.ConnectPage })));

const SessionContext = createContext(null);

/** Session-ending actions, or null outside the sign-in gate (render tests). */
export const useSession = () => useContext(SessionContext);

/**
 * Decides signed in or out (one `GET /api/me` at start), shows the account screens or, for a signed-in user,
 * `children(dataLayer, key)`. While a session is confirmed the data layer runs; it is stopped when the session
 * ends (sign-out, a 401 on a non-auth request, socket close 4001). Unsent drafts stay in the layer for this tab
 * and the same account (nothing of them in the browser's storage); another account gets a fresh layer.
 */
export function AuthRoot({ api = routes, createLayer = createDataLayer, children }) {
  useState(captureResetToken); // first: the reset token leaves the address bar before any request is made
  const [verifiedEmail] = useState(takeVerifiedEmail); // (and so does the address a verification link was for)
  const location = useLocation();
  const route = useMemo(() => parseRoute(location), [location]);
  const [box, setBox] = useState(() => ({ layer: createLayer(), id: 0 }));
  /** The layer running now, for the handlers that retire it before anything else happens. */
  const boxRef = useRef(box);
  boxRef.current = box;
  const [session, setSession] = useState({ status: "loading", expired: false });
  const accountId = useRef(null);
  const requested = useRef(false);
  // What the sign-in has to say in the app it opens, with the account it is about: kept until the app takes it, once (AppShell.jsx; the
  // terms may be asked in between, and somebody else may sign in in another tab meanwhile).
  const news = useRef(null);

  const signingOut = useRef(false);

  const end = useCallback((expired) => {
    // The service closes our socket with 4001 on a deliberate sign-out too; that is not an expiry.
    const wasExpired = expired && !signingOut.current;
    news.current = null;
    bumpSessionEpoch();
    setAccount(null);
    pushSessionEnded(); // (In the iOS shell: the badge goes; a no-op in a browser.)
    webPushSessionEnded(); // (In a browser: what is shown of this account goes, and the address it is reached at.)
    forgetDrafts(); // (What was typed in a form does not outlive the session: gone at sign-out, not at the next shell.)
    boxRef.current.layer.forgetUnsent?.(); // (Nor do my unsent words outlive it in the browser's storage.)
    setSession((s) => (s.status === "out" ? s : { status: "out", expired: wasExpired && s.status === "in", deletion: s.deletion }));
  }, []);

  const confirm = useCallback(
    (me) => {
      const another = accountId.current !== null && accountId.current !== me.id;
      // The cookie already belongs to the next account. A DELETE would unbind their phone.
      // Drop the old registration locally so the new layer registers and moves the token.
      if (another) pushSessionEnded();
      if (news.current?.id !== me.id) news.current = null;
      // A retired layer (the account changed under it) is never started again, whoever is confirmed now (T2 fix 4, U1).
      const retired = boxRef.current.layer.isRetired?.() === true;
      // A new session epoch first: an answer of the session before that lands from now on (a 401 included) is about that session.
      bumpSessionEpoch();
      accountId.current = me.id;
      // Every request from now on names this account (http.js `setAccount`): the service answers none for another.
      setAccount(me.id);
      webPushSignedIn(me.id, api);
      draftsOf(me.id);
      if (another || retired) {
        // Nothing of the account before is kept: its layer (retired at once: nothing more of it is applied, it signs nobody out; stopped
        // as the new one starts), what was typed in its forms.
        boxRef.current.layer.retire?.();
        if (another) {
          forgetDrafts();
          boxRef.current.layer.forgetUnsent?.();
        }
        const layer = createLayer();
        setBox((b) => ({ layer, id: b.id + 1 }));
      }
      // An account that has not accepted the documents in force (GET /api/me `termsAccepted`) is asked first; until then the
      // app is not shown and its data layer does not run.
      // Only while the site requires them (`termsRequired`; false while the texts are drafts: nobody is asked).
      // (`email`: what 修改密码 has in its box, so that nobody types their own address again.)
      setSession({ status: me?.termsAccepted === false && me?.termsRequired !== false ? "terms" : "in", expired: false, email: me?.email ?? "" });
    },
    [api, createLayer],
  );
  const signedInWith = useCallback(
    (me, said = null) => {
      news.current = said && { id: me.id, said };
      confirm(me);
    },
    [confirm],
  );
  const takeNews = useCallback(() => {
    const said = news.current?.said ?? null;
    news.current = null;
    return said;
  }, []);
  const accepted = useCallback(() => setSession((s) => (s.status === "terms" ? { ...s, status: "in", expired: false } : s)), []);

  const loadMe = useCallback(() => {
    api.getMe().then(confirm, (err) => (err?.status === 401 ? end(false) : setSession({ status: "failed", expired: false })));
  }, [api, confirm, end]);

  useEffect(() => {
    if (requested.current) return;
    requested.current = true;
    loadMe();
  }, [loadMe]);

  useEffect(() => {
    setUnauthenticatedHandler(() => end(true));
    return () => setUnauthenticatedHandler(null);
  }, [end]);

  // A request the service refused for the account it named (409 account_changed: someone else signed in in this browser since — the
  // memory settings' GET /api/me among them): the layer running is retired at once, then who is signed in is read (naming no account)
  // and confirmed, as a sign-in confirms one: their own layer, everything bound to the account mounted again (T2 fix 3, S1). One reading
  // at a time; the refused requests never settle (http.js).
  const checkingAccount = useRef(false);
  useEffect(() => {
    setAccountChangedHandler(() => {
      if (checkingAccount.current) return;
      checkingAccount.current = true;
      boxRef.current.layer.retire?.();
      bumpSessionEpoch();
      // Not the old account's screen meanwhile: the gate is loading until who is signed in is known (T2 fix 4, U1).
      setSession({ status: "loading", expired: false });
      api.getMe({ anyAccount: true }).then(
        (me) => {
          checkingAccount.current = false;
          confirm(me);
        },
        (err) => {
          checkingAccount.current = false;
          if (err?.status === 401) end(false);
          else setSession({ status: "failed", expired: false });
        },
      );
    });
    return () => setAccountChangedHandler(null);
  }, [api, confirm, end]);

  // The service refuses every signed-in request until the documents in force are accepted (403 terms_required): a tab that
  // was open when a new version came in asks too. Its data layer stops until the question is answered.
  useEffect(() => {
    setTermsRequiredHandler(() => setSession((s) => (s.status === "in" ? { ...s, status: "terms", expired: false } : s)));
    return () => setTermsRequiredHandler(null);
  }, []);

  // A tab that only shows a public page (the terms, opened from Settings in a new tab) runs no data layer: no socket for it. Nor does the
  // question of an assistant that asks to connect: that page leaves for the assistant again as soon as it is answered.
  const running = session.status === "in" && route.name !== "legal" && route.name !== "connect";
  // Only a visit that was signed out from the start keeps the page it came for: a sign-out or an expiry must not hand the page of this
  // account to whoever signs in next.
  const wasIn = useRef(false);
  if (session.status === "in" || session.status === "terms") wasIn.current = true;
  useEffect(() => {
    if (!running) return undefined;
    const { layer } = box;
    const off = layer.onSignedOut(() => end(true));
    // A sync that answers for another account (someone else signed in in this browser): that account is confirmed here, as a
    // sign-in confirms one: its own layer, a new session epoch, everything bound to the account mounted again (`confirm`).
    const offAccount = layer.onAccountChanged?.((me) => confirm(me)) ?? (() => {});
    layer.start({ paused: startsInBackground(), accountId: accountId.current });
    return () => {
      off();
      offAccount();
      layer.stop();
    };
  }, [running, box, end, confirm]);
  // The iOS shell, when this page is in it (src/shell/): pause and resume of the socket, the phone's push registration.
  useShellSession({ running, layer: box.layer, api });

  const signOut = useCallback(async () => {
    signingOut.current = true;
    try {
      // (While the session still exists. In the iOS shell: the phone is unbound and the badge cleared; in a browser: shell/webPush.js.)
      await unregisterPush(api);
      await unregisterWebPush(api);
      await api.signOut();
    } catch (error) {
      if (error?.status !== 401) {
        signingOut.current = false;
        // (A sign-out that failed leaves the person signed in: the phone or the browser that was unbound for it is bound again.)
        registerPush(api);
        webPushSignedIn(accountId.current, api);
        return { ok: false, error };
      }
    }
    end(false);
    signingOut.current = false;
    return { ok: true };
  }, [api, end]);
  // The service ends the session before returning the deadline. A socket close can unmount Settings
  // first, so keep the request and its receipt here. An answer for a retired account must do nothing.
  const deleteAccount = useCallback(async (password) => {
    const pending = { pending: true };
    setSession((s) => ({ ...s, deletion: pending }));
    const result = await box.layer.actions.deleteAccount(password);
    if (box.layer.isRetired?.()) return result;
    if (result.ok) end(false);
    setSession((s) => {
      if (s.deletion !== pending) return s;
      if (result.ok) return { ...s, expired: false, deletion: { finalAt: result.value } };
      // If the connection died after revocation we cannot tell whether the request committed.
      if (s.status === "out" && result.error?.status !== 401) return { ...s, expired: false, deletion: { unknown: true } };
      return { ...s, deletion: null };
    });
    return result;
  }, [box, end]);
  const unsentKept = useCallback(() => box.layer.unsentKept?.(accountId.current) ?? false, [box]);
  const sessionApi = useMemo(() => ({ signOut, unsentKept, deleteAccount, takeNews }), [signOut, unsentKept, deleteAccount, takeNews]);

  // What a password reset answered, while its page says that it is done. The address is the sign-in's from then on, in the place of the used link's: a
  // reload opens the sign-in, not a page that calls the link invalid.
  const [reset, setReset] = useState(null);
  useLayoutEffect(() => {
    if (reset) navigate("/signin", { replace: true });
  }, [reset]);
  // (Gone Back from there: the sign-in is an ordinary page again.)
  useEffect(() => {
    if (route.name !== "signin") setReset(null);
  }, [route.name]);
  // A public page opens whatever the session is doing, also when the service cannot be reached.
  const decision = reset && route.name === "signin" ? { view: "reset" } : session.status === "failed" && route.name !== "legal" ? { view: "failed" } : decide(route, session.status);
  useEffect(() => {
    if (!decision.redirect) return;
    // A page of the app opened signed out is opened after the sign-in.
    if (decision.redirect === "/signin" && route.name === "app" && !wasIn.current) rememberReturn(globalThis.location.pathname);
    // (The handle of a connect request is after the `#`: kept in this tab's memory alone.)
    if (decision.redirect === "/signin" && route.name === "connect" && !wasIn.current) rememberReturn(`/connect${globalThis.location.hash}`);
    navigate(decision.redirect === "/" ? takeReturn() ?? "/" : decision.redirect, { replace: true });
  }, [decision.redirect]);

  // A tapped notification opened while signed out goes on after the sign-in, as a page of the app opened signed out does (a page that had a
  // signed-in account keeps nothing: the next sign-in may be another person's).
  useOpenWhileSignedOut(
    session.status === "out",
    useCallback((path) => {
      // Someone half-way through a register, a reset or a verification is not thrown back to the sign-in: the tap is dropped (it is only a
      // shortcut to a page; they are not signed in yet, and may be another person than the one it was meant for).
      const where = parseRoute(globalThis.location).name;
      if (where !== "app" && where !== "signin") return;
      if (!wasIn.current) rememberReturn(path);
      if (where !== "signin") navigate("/signin", { replace: true });
    }, []),
  );

  // A change of account screen (a link from 注册 to 登录) takes the control that was pressed with the old screen: the focus goes to
  // the new screen's heading, which names it. (The first screen of a visit is left alone.)
  const shownView = useRef(null);
  useLayoutEffect(() => {
    const was = shownView.current;
    shownView.current = decision.view;
    if (!was || was === decision.view || decision.view === "app" || decision.view === "loading") return;
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    const heading = document.querySelector(".auth-card h1");
    if (!heading) return;
    heading.setAttribute("tabindex", "-1");
    heading.focus({ preventScroll: true });
  }, [decision.view]);

  const signedIn = session.status === "in" || session.status === "terms";
  switch (decision.view) {
    case "app":
      return <SessionContext.Provider value={sessionApi}>{children(box.layer, box.id)}</SessionContext.Provider>;
    case "legal":
      return (
        <ChunkBoundary>
          <Suspense fallback={<Loading />}>
            <LegalPage doc={route.doc} api={api} />
          </Suspense>
        </ChunkBoundary>
      );
    case "connect":
      return (
        <ChunkBoundary>
          <Suspense fallback={<Loading />}>
            <ConnectPage key={accountId.current ?? ""} api={api} handle={globalThis.location.hash.slice(1)} onHome={() => navigate("/", { replace: true })} />
          </Suspense>
        </ChunkBoundary>
      );
    case "accept":
      // The session's own form (its account and layer): another account confirmed while one was being sent gets a fresh one, never a
      // form whose submit waits for ever on an answer refused for the account before (T2 fix 4, U2).
      return <AcceptTerms key={`${accountId.current ?? ""}:${box.id}`} api={api} onAccepted={accepted} signOut={signOut} unsent={unsentKept} />;
    case "signin":
      if (session.deletion?.pending) return <Loading />;
      return <SignIn api={api} expired={session.expired} deletion={session.deletion} onSignedIn={signedInWith} />;
    case "register":
      return <Register api={api} signedIn={signedIn} />;
    case "verify":
      if (route.verified) return <SignIn key="verified" api={api} verified email={verifiedEmail} onSignedIn={signedInWith} />;
      return <Verify api={api} error={route.error} signedIn={signedIn} />;
    case "forgot":
      return <Forgot key={session.email ?? ""} api={api} signedIn={signedIn} email={session.email} />;
    case "reset":
      return <ResetPassword api={api} signedIn={signedIn} done={reset} onDone={setReset} onSignIn={() => setReset(null)} />;
    case "failed":
      return (
        <LoadFailed
          onRetry={() => {
            setSession({ status: "loading", expired: false });
            loadMe();
          }}
        />
      );
    default:
      return <Loading />;
  }
}
