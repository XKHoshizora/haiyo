import { App as AntApp, ConfigProvider } from "antd";
import zhCN from "antd/locale/zh_CN";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ApiContext } from "./api.js";

/** The query cache: nothing refetched on focus or retried by itself (§2b), held in memory only. */
export function makeQueryClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false }, mutations: { retry: false } } });
}

/**
 * Everything a screen stands on: antd in Simplified Chinese (its own zh_CN pack), no space put between two Chinese characters of a
 * button, the query cache and the API client.
 */
export function AdminProviders({ api, queryClient, children }) {
  return (
    <ConfigProvider locale={zhCN} button={{ autoInsertSpace: false }}>
      <AntApp>
        <QueryClientProvider client={queryClient}>
          <ApiContext.Provider value={api}>{children}</ApiContext.Provider>
        </QueryClientProvider>
      </AntApp>
    </ConfigProvider>
  );
}
