import { Card, Descriptions, Empty, Flex, Spin, Table } from "antd";
import { useNarrow } from "./narrow.js";

/** A table's columns as wide as their content (rather than one squeezed to a character a line); narrower, it scrolls inside itself. */
const WIDE = { x: "max-content" };

/**
 * Every list of the back office. From a tablet's width up: antd's Table with the props given — its columns as wide as their content
 * (`scroll`, unless a screen sets its own), the table scrolling sideways inside itself when narrower. At a phone's width
 * (kit/narrow.js): one card per row instead — each titled column a 「label：value」 line (a line with nothing to say is left out), and
 * the untitled column, the row's buttons, at the bottom of the card — so nothing is off-screen and every action is in reach without
 * scrolling sideways.
 *
 * The columns are antd's (`title`, `dataIndex`, `render(value, row, index)`, `key`); a row's key is `rowKey`, a field name or a function.
 */
export function DataTable({ columns, dataSource, rowKey, loading, locale, scroll = WIDE, ...table }) {
  const narrow = useNarrow();
  if (!narrow) return <Table columns={columns} dataSource={dataSource} rowKey={rowKey} loading={loading} locale={locale} scroll={scroll} {...table} />;
  return <Cards columns={columns} rows={dataSource ?? []} rowKey={rowKey} loading={loading === true} empty={locale?.emptyText} />;
}

/** What a column shows for a row, as antd's Table would draw it in the cell. */
const cell = (column, row, index) => {
  const value = column.dataIndex === undefined ? undefined : row[column.dataIndex];
  return column.render ? column.render(value, row, index) : value;
};
/** Whether a cell has anything to show (0 does). */
const shown = (content) => content !== null && content !== undefined && content !== "" && content !== false;

function Cards({ columns, rows, rowKey, loading, empty }) {
  const keyOf = typeof rowKey === "function" ? rowKey : (row) => row[rowKey ?? "key"];
  const fields = columns.filter((c) => shown(c.title));
  const actions = columns.filter((c) => !shown(c.title));
  if (rows.length === 0) return loading ? <Spin style={{ display: "block", padding: 24 }} /> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={empty} />;
  return (
    <Spin spinning={loading}>
      <Flex vertical gap={12} data-testid="cards">
        {rows.map((row, index) => {
          const key = keyOf(row);
          const items = fields
            .map((c, i) => ({ key: c.key ?? c.dataIndex ?? i, label: c.title, children: cell(c, row, index) }))
            .filter((item) => shown(item.children));
          const buttons = actions.map((c) => cell(c, row, index)).filter(shown);
          return (
            <Card key={key} size="small" data-row-key={key} actions={buttons.length > 0 ? buttons : undefined}>
              <Descriptions column={1} size="small" items={items} styles={{ label: { flex: "none" }, content: { minWidth: 0, overflowWrap: "anywhere" } }} />
            </Card>
          );
        })}
      </Flex>
    </Spin>
  );
}
