# CKAD 模擬測驗

純前端（無需安裝、無需真實 Kubernetes 叢集）的 CKAD 練習網站，內建一個模擬 kubectl 的終端機。

## 使用方式

直接用瀏覽器開啟 `index.html`，或啟動任一簡易 HTTP server（因為用了 ES module，部分瀏覽器對 `file://` 載入 module 有限制，建議用 server）：

```bash
cd ckad-mock-exam
python3 -m http.server 8731
# 開瀏覽器到 http://localhost:8731/
```

## 功能

- **完整模擬考**：16 題，涵蓋 CKAD 六大考綱領域（依官方權重比例分配），可選 30/60/90/120 分鐘倒數計時，交卷後才看結果。
- **分類練習**：不計時，可選領域，每題可即時「檢查」與查看「參考解答」。
- **模擬終端機**：支援 `kubectl`/`k` 別名、常用動詞（get/describe/create/apply/delete/run/expose/scale/label/annotate/logs/exec/rollout/set image/patch/edit...）、`-o yaml/json`、`--dry-run=client`、重導向 `>`/`>>`、heredoc（`cat <<EOF > file.yaml` 或 `cat <<EOF | kubectl apply -f -`）、指令歷史（↑/↓）、`vi`/`nano` 彈窗編輯器。
- 每題都有獨立的虛擬叢集環境，彼此互不影響；可隨時「重置此題環境」重來。
- 成績會存在瀏覽器 localStorage，首頁會顯示歷史成績。

## 限制（這是練習工具，不是真實叢集）

- 沒有真正的排程器／容器執行時：資源建立後立即視為 Running / Succeeded，不會模擬真實的啟動延遲或失敗（除了刻意設計的除錯題）。
- `kubectl exec` 只模擬了少數指令（`env`/`printenv`、`cat`、`ls`、`hostname`、`whoami`/`id`）。
- YAML 解析器是官方 YAML 的精簡子集，足以應付一般 K8s manifest，但不保證 100% 相容所有 YAML 語法。
- 不會真的對外連網／建立容器，純粹是記憶體中的物件模擬，重新整理頁面會重置所有進度。

## 專案結構

```
index.html / styles.css        畫面與樣式
js/yamlParser.js                極簡 YAML 解析器
js/yamlStringify.js             物件轉回 YAML 文字（供 -o yaml / 編輯用）
js/clusterStore.js              虛擬叢集的資源儲存與查詢
js/materialize.js               建立/更新資源時的副作用（自動產生 Pod、計算 ClusterIP...）
js/fileSystem.js                虛擬檔案系統與 heredoc 解析
js/kubectlEngine.js             kubectl 指令解析與執行
js/terminal.js                  瀏覽器終端機 UI 元件
js/tasks.js                     16 道題目（題目敘述、情境建置、自動評分）
js/app.js                       主程式：流程控制、計時、計分、檢討畫面
```
