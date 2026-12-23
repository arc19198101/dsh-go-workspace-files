# dsh-go-workspace-files

dsh-go 手机原生「工作区文件」面板：浏览、预览、选择、复制、移动、重命名、删除、
新建文件夹、上传和下载当前会话工作区里的文件，也可以把选中的文件直接发给当前对话模型。

## 安装

```sh
dsh plugin --profile web add github:arc19198101/dsh-go-workspace-files
```

安装后打开 App；如果面板没出现，到「引擎」页重启一次引擎。

## 在哪看

- 输入框上方的「文件」胶囊 → 打开工作区文件面板。
- 对话详情 / 「全部功能」里也能找到「工作区文件」。

## 说明

- 面板以当前会话的工作区为根目录；从「全部功能」打开时用 `~/workspace`。
- 导出目录优先用 `/sdcard/Download/DSH-Go`（Android），否则 `~/Downloads/DSH-Go`。

## License

MIT
