# CSU Report 命令手册（report）

`csucli report` 是本地 CSU Report 的命令入口。模板、校徽、示例数据和 Word 生成代码仍在独立仓库内；CLI 不会自动下载、更新或安装它，也无需 CSU 登录。

课程、实验、实践、课程设计及畅课要求提交的报告，优先运行 `csucli --json report skill`，读取 `data.skill_path` 指向的 `SKILL.md`，按模板写好脚本后再生成 Word。这个命令只定位本地文件，不启动 Python。老师或用户指定了其他格式时，按指定格式制作；生成不等于提交。

## 一次性配置

使用自己信任且含 `skills/csu-report/scripts/report_cli.py` 的新版 CSU Report 工作副本。对于源码运行或 `npm link` 安装，若它与 `csucli` 是同级目录且名为 `CSU-report-skill`，通常不用设置路径。其他布局设 `CSUCLI_REPORT_ROOT`：

```sh
git clone https://github.com/qichen-sbgh/CSU-report-skill.git
export CSUCLI_REPORT_ROOT="/path/to/CSU-report-skill"
python3 -m venv "$CSUCLI_REPORT_ROOT/.venv"
"$CSUCLI_REPORT_ROOT/.venv/bin/python" -m pip install -r "$CSUCLI_REPORT_ROOT/requirements.txt"
```

解释器优先使用 `CSUCLI_REPORT_PYTHON` 指定的可执行文件，其次使用外部仓库的 `.venv`（Windows 为 `.venv\Scripts\python.exe`），最后尝试 `python3`（Windows 为 `python`）。当前外部仓库若没有 `report_cli.py`，旧版签出无法作为生成后端。新版模板会把 `题目` 同时写入封面居中主标题和信息表；生成完整报告时应传入具体题目，不要使用泛称“报告”。

## 命令

```sh
csucli report example --output-dir "./reports"
csucli report cover --fields "./cover.json" --output "./reports/实验报告封面.docx"
csucli --json report generate "./my_report.py" --output-dir "./reports"
csucli report fill "./reports/实验报告.docx" --course 12345 --fields "./cover.json"
```

- `example`：用演示数据生成两页实验报告，含附件 7 样式的校徽封面。同名输出已存在时不覆盖。
- `cover`：只生成一页可编辑的封面，不覆盖现有文件。`--fields` 是可选的 UTF-8 JSON 文件，支持 `题目`、`学生`、`学号`、`专业班级`、`指导教师`、`学院`；缺项留空，学号请用字符串保留前导零。例：`{"题目":"单摆周期测量实验","学号":"0000000000"}`。`题目` 同时决定封面大标题和表格中的题目值。
- `generate`：运行按外部 CSU Report 技能编写的 Python 脚本；只运行自己信任的本地脚本，它拥有当前系统用户的权限并可覆盖文件。默认的输出目录是当前目录。
- `fill`：填写已有附件 7 样式封面，不改正文，缺项保留原值。可用 `--output` 另存为新文件；不指定则更新原文件。`--fields` 里的 `null` 或空字符串可清空指定栏位；填写 `题目` 时会同步更新封面大标题。
- `cover` 和 `fill` 的 `--course` 是可选的畅课课程 ID（可用 `csucli tronclass courses list` 查询）。仅在指定它时使用现有会话读取本人的姓名、学号、学院及该课唯一任课教师；不猜专业班级或多位教师中该写谁。手工字段优先，结果不会回显个人资料，也不写全局配置。配置了 CAS 凭据且畅课会话失效时可自动登录一次，仍遵循通用的 `--no-auto-login` 和交互验证规则。结果请核对，尤其是指导教师是否与作业要求一致。

`--json` 成功结果中的 `data.output_files` 是输出文件的绝对路径列表。真实个人信息的 `cover.json` 和生成文档不要提交到 Git。附件 7 是材料册封面，不替代附件 6 的毕业论文题名页。
