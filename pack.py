#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
把 localMiwifi 打包成可分发给任意 Windows 设备的 ZIP。

要点：
  1. 用 Python zipfile 打包并显式写入 UTF-8 文件名标记，
     避免 Windows 内置「压缩为 ZIP 文件」在中文名上乱码。
  2. 排除运行时产物（logs/、临时文件、playwright 快照等）。
  3. 目录名与文件内路径保持 ASCII，中文只出现在「文件名」里且已做 UTF-8 标记。
  4. 可选内置 Node 运行时（runtime/node.exe），使包做到解压即用，
     目标设备无需预先安装 Node.js。

用法：
    python pack.py [输出目录]           # 默认带内置运行时
    python pack.py [输出目录] --lite    # 不带运行时，体积小
    python pack.py [输出目录] --both    # 一次打出两版，并校验两版内容一致
"""
import hashlib
import os
import shutil
import sys
import zipfile

BASE = os.path.dirname(os.path.abspath(__file__))
PKG_NAME = "MiwifiDownload_Localweb"

# 只打包这些
INCLUDE_FILES = [
    "server.js",
    "router-login.js",
    "lanip.js",
    "node-probe.js",
    "portcheck.js",
    "killproc.js",
    "start.bat",
    "stop.bat",
    "README.md",
    "DISCLAIMER.md",
    "SECURITY.md",
    "CONTRIBUTING.md",
    "CODE_OF_CONDUCT.md",
    "LICENSE",
    "CHANGELOG.md",
]
INCLUDE_DIRS = ["public", "docs"]

# 明确排除
EXCLUDE_DIR_NAMES = {"logs", "node_modules", ".playwright-cli", "__pycache__", ".git"}
EXCLUDE_EXT = {".log", ".tmp", ".db", ".pyc", ".zip"}
EXCLUDE_NAMES = {"dbg.bat", "out.txt", "stopout.txt", "pack.py", "pack.pyc"}

# ZIP 内的时间戳固定，保证可复现构建
FIXED_TIME = (2026, 12, 7, 12, 0, 0)

# 内置运行时的候选来源，按优先级排列。
# 第一个存在的即被采用；找不到时退回轻量包并给出提示。
# 说明：优先用 PATH 上的 node，其次是常见安装目录与版本管理器目录。
NODE_RUNTIME_CANDIDATES = [
    # nvm / volta / fnm 等版本管理器的常见位置
    os.path.join(os.path.expanduser("~"), "AppData", "Local", "Volta", "bin", "node.exe"),
    os.path.join(os.path.expanduser("~"), "AppData", "Roaming", "nvm", "current", "node.exe"),
    os.path.join(os.environ.get("ProgramFiles", r"C:\Program Files"), "nodejs", "node.exe"),
    os.path.join(os.environ.get("LocalAppData", ""), "Programs", "nodejs", "node.exe"),
]


def find_node_on_path():
    """在 PATH 上找 node.exe。"""
    for d in os.environ.get("PATH", "").split(os.pathsep):
        if not d:
            continue
        cand = os.path.join(d, "node.exe")
        if os.path.isfile(cand):
            return cand
    return None


def find_node_exe():
    """找一个可内置的 node.exe，优先 PATH，其次常见安装位置。"""
    on_path = find_node_on_path()
    if on_path:
        return on_path
    for cand in NODE_RUNTIME_CANDIDATES:
        if os.path.isfile(cand):
            return cand
    return None


def should_skip_dir(name):
    return name in EXCLUDE_DIR_NAMES or name.startswith(".")


def collect(with_runtime):
    """返回 [(绝对路径, ZIP 内相对路径), ...]"""
    items = []

    for fn in INCLUDE_FILES:
        p = os.path.join(BASE, fn)
        if os.path.isfile(p):
            items.append((p, os.path.join(PKG_NAME, fn)))
        else:
            print("  [skip] 缺失: %s" % fn)

    for d in INCLUDE_DIRS:
        dpath = os.path.join(BASE, d)
        if not os.path.isdir(dpath):
            print("  [skip] 缺失目录: %s" % d)
            continue
        for root, dirs, files in os.walk(dpath):
            dirs[:] = [x for x in dirs if not should_skip_dir(x)]
            for f in sorted(files):
                if f in EXCLUDE_NAMES:
                    continue
                if os.path.splitext(f)[1].lower() in EXCLUDE_EXT:
                    continue
                full = os.path.join(root, f)
                rel = os.path.relpath(full, BASE)
                items.append((full, os.path.join(PKG_NAME, rel)))

    if with_runtime:
        node = find_node_exe()
        if node:
            items.append((node, os.path.join(PKG_NAME, "runtime", "node.exe")))
            lic = os.path.join(os.path.dirname(node), "LICENSE")
            if os.path.isfile(lic):
                items.append((lic, os.path.join(PKG_NAME, "runtime", "LICENSE")))
            print("  内置运行时: %s" % node)
        else:
            print("  [warn] 未找到可内置的 node.exe，将输出轻量包（目标设备需自备 Node.js 18+）")

    return items


def build(out_dir, with_runtime=True):
    os.makedirs(out_dir, exist_ok=True)
    items = collect(with_runtime)
    if not items:
        print("没有可打包的文件")
        return None

    suffix = "" if with_runtime else "-Lite"
    zip_path = os.path.join(out_dir, "%s%s.zip" % (PKG_NAME, suffix))
    if os.path.exists(zip_path):
        try:
            os.remove(zip_path)
        except OSError as e:
            print("  [warn] 无法覆盖旧包: %s" % e)

    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for full, arcname in items:
            zi = zipfile.ZipInfo(arcname, date_time=FIXED_TIME)
            zi.compress_type = zipfile.ZIP_DEFLATED
            # 关键：显式标记文件名为 UTF-8，解压到中文名不会乱码
            zi.flag_bits |= 0x800
            # 可执行文件保留可执行位，其余为普通文件
            if arcname.endswith(".exe"):
                zi.external_attr = 0o755 << 16
            else:
                zi.external_attr = 0o644 << 16
            with open(full, "rb") as f:
                zf.writestr(zi, f.read())

    size = os.path.getsize(zip_path)
    print("打包完成: %s  (%.1f MB, %d 个文件)" % (zip_path, size / 1048576, len(items)))
    for _, arc in items:
        print("   ", arc)
    return zip_path


def zip_digest(zip_path, member):
    """取 ZIP 内某个成员的内容哈希（用于跨版本一致性校验）。"""
    with zipfile.ZipFile(zip_path) as z:
        try:
            data = z.read(member)
        except KeyError:
            return None
    return hashlib.sha256(data).hexdigest()


def verify_consistency(full_path, lite_path):
    """
    校验「自包含版」与「轻量版」除 runtime 外的内容完全一致。

    这是必须做的：两个包如果分别打包，很容易出现「一版新、一版旧」
    （踩过：Lite 版还留着旧的 start.bat，而自包含版已经是新的）。
    """
    print("\n=== 两版一致性校验 ===")
    ok = True
    with zipfile.ZipFile(full_path) as zf, zipfile.ZipFile(lite_path) as zl:
        full_names = {i.filename for i in zf.infolist()}
        lite_names = {i.filename for i in zl.infolist()}
        # 差异只允许出现在 runtime/ 下
        only_full = full_names - lite_names
        only_lite = lite_names - full_names
        unexpected = {n for n in only_full if "/runtime/" not in n} | only_lite
        if unexpected:
            print("  [FAIL] 两版文件清单不一致: %s" % ", ".join(sorted(unexpected)))
            ok = False
        else:
            print("  [OK]   文件清单一致（差异仅 runtime/）")
        # 共有文件逐个比对哈希
        common = sorted(full_names & lite_names)
        diff = []
        for name in common:
            if zip_digest(full_path, name) != zip_digest(lite_path, name):
                diff.append(name)
        if diff:
            print("  [FAIL] 内容不一致: %s" % ", ".join(diff))
            ok = False
        else:
            print("  [OK]   %d 个共有文件内容完全一致" % len(common))
    print("  结果: %s" % ("一致 ✅" if ok else "不一致 ❌"))
    return ok


if __name__ == "__main__":
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    lite = "--lite" in sys.argv[1:]
    both = "--both" in sys.argv[1:]
    out = args[0] if args else os.path.join(BASE, "..", "dist")
    out = os.path.abspath(out)

    if both:
        full = build(out, with_runtime=True)
        print()
        lite_path = build(out, with_runtime=False)
        if full and lite_path:
            verify_consistency(full, lite_path)
    else:
        build(out, with_runtime=not lite)
