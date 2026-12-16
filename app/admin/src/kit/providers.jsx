import { useEffect, useState } from "react";
import { App as AntApp, ConfigProvider, theme } from "antd";
import zhCN from "antd/locale/zh_CN";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ApiContext } from "./api.js";

/** The query cache: nothing refetched on focus or retried by itself (§2b), held in memory only. */
export function makeQueryClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false }, mutations: { retry: false } } });
}

const DARK = "(prefers-color-scheme: dark)";
/** Whether the device asks for dark colours now (and from then on, as it changes): the back office follows it, as the people's site does. */
export function usePrefersDark() {
  const [dark, setDark] = useState(() => typeof window !== "undefined" && window.matchMedia?.(DARK).matches === true);
  useEffect(() => {
    const query = window.matchMedia?.(DARK);
    if (!query) return undefined;
    const changed = () => setDark(query.matches);
    query.addEventListener?.("change", changed);
    return () => query.removeEventListener?.("change", changed);
  }, []);
  return dark;
}

/**
 * Everything a screen stands on: antd in Simplified Chinese (its own zh_CN pack), its light or dark algorithm as the device asks, no space
 * put between two Chinese characters of a button, the query cache and the API client.
 */
export function AdminProviders({ api, queryClient, children }) {
  const dark = usePrefersDark();
  return (
    <ConfigProvider locale={zhCN} button={{ autoInsertSpace: false }} theme={{ algorithm: dark ? theme.darkAlgorithm : theme.defaultAlgorithm }}>
      <AntApp>
        <QueryClientProvider client={queryClient}>
          <ApiContext.Provider value={api}>{children}</ApiContext.Provider>
        </QueryClientProvider>
      </AntApp>
    </ConfigProvider>
  );
}
