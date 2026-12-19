# 开源组件与许可

Haiyo 自有代码采用 MIT（见 [LICENSE](LICENSE)）。下面列出随产品分发、许可要求署名的第三方组件；许可全文在 [THIRD-PARTY-LICENSES.txt](THIRD-PARTY-LICENSES.txt)。依赖升级后运行 `node scripts/generate-notices.mjs` 重新生成。

运营后台用到的组件另见 [app/admin/THIRD-PARTY-NOTICES.md](app/admin/THIRD-PARTY-NOTICES.md)。

## 服务端：Agent 生成 Word 和 PDF

app/service 生成 Word 和 PDF 文件用到的包（docx、pdfkit 和它们带来的包，版本来自 app/service/package-lock.json）：

| 包 | 版本 | 许可 |
| --- | --- | --- |
| @noble/ciphers | 2.4.0 | MIT |
| @noble/hashes | 2.4.0 | MIT |
| @types/node | 26.6.6 | MIT |
| brotli | 2.2.0 | MIT |
| dfa | 2.0.0 | MIT |
| docx | 9.16.2 | MIT |
| fflate | 0.8.4 | MIT |
| fontkit | 3.1.1 | MIT |
| linebreak | 2.2.0 | MIT |
| nanoid | 6.0.2 | MIT |
| pdfkit | 0.21.0 | MIT |
| png-js | 3.0.0 | MIT |
| restructure | 3.0.2 | MIT |
| undici-types | 8.9.0 | MIT |
| unicode-properties | 2.0.2 | MIT |
| unicode-trie | 3.0.0 | MIT |

PDF 嵌入的字体：Noto Sans CJK SC 和 Noto Sans CJK JP（Regular、Bold），SIL Open Font License 1.1，许可全文见 app/service/assets/fonts/LICENSE-OFL.txt。生成 PDF 时只嵌入用到的字形。
