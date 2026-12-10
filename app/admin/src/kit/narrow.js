import { Grid } from "antd";

/**
 * A phone's width: below antd's `md` (768 px). There the shell's menu is a drawer (App.jsx) and every list is drawn as cards
 * (kit/DataTable.jsx); from `md` up, the side menu and tables.
 */
export const useNarrow = () => Grid.useBreakpoint().md !== true;
