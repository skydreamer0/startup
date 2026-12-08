#!/usr/bin/env python3
"""Local RC.1 operator interface; all privileged operations stay in local-release.mjs."""
import json
import os
import subprocess
import sys
import threading
import tkinter as tk
from tkinter import filedialog, messagebox, ttk
from pathlib import Path
from uuid import uuid4
import webbrowser

ROOT = Path(__file__).resolve().parent
RELEASE = ROOT / 'local-release.mjs'
os.environ['PATH'] = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:' + os.environ.get('PATH', '')

class Launcher:
    def __init__(self, window):
        self.window = window
        self.busy = False
        window.protocol('WM_DELETE_WINDOW', self.close)
        window.title('Pharmacy RC.1 — 本機試用')
        frame = ttk.Frame(window, padding=16)
        frame.grid(sticky='nsew')
        ttk.Label(frame, text='Pharmacy RC.1 本機試用', font=('', 18, 'bold')).grid(row=0, column=0, columnspan=3, sticky='w')
        ttk.Label(frame, text='僅限隔離試用；尚未核准門市營運。請先閱讀安裝說明。').grid(row=1, column=0, columnspan=3, sticky='w', pady=8)
        self.keys = tk.StringVar()
        self.socket = tk.StringVar(value=str(Path.home() / '.docker/run/docker.sock'))
        for row, title, var in [(2, '私密金鑰檔', self.keys), (3, 'Docker Unix socket', self.socket)]:
            ttk.Label(frame, text=title).grid(row=row, column=0, sticky='w')
            ttk.Entry(frame, textvariable=var, width=53).grid(row=row, column=1, sticky='ew', padx=5, pady=4)
            ttk.Button(frame, text='選擇…', command=lambda v=var: self.choose(v)).grid(row=row, column=2)
        self.status = tk.StringVar(value='依序建立金鑰、檢查設定、首次安裝，再建立唯讀帳戶。')
        ttk.Label(frame, textvariable=self.status, wraplength=600).grid(row=4, column=0, columnspan=3, sticky='w', pady=10)
        actions = [('1 建立金鑰', 'init'), ('2 檢查設定', 'check'), ('3 首次安裝', 'start'), ('4 建立唯讀帳戶', 'first-store'), ('5 登記主管', 'SUPERVISOR'), ('6 登記收銀員', 'CASHIER'),
                   ('設定第一庫位（需先停止）', 'first-location'), ('狀態', 'status'), ('啟動既有安裝', 'resume'), ('停止', 'stop')]
        buttons = ttk.Frame(frame); buttons.grid(row=5, column=0, columnspan=3, sticky='w')
        self.buttons = []
        for index, (label, action) in enumerate(actions):
            button = ttk.Button(buttons, text=label, command=lambda a=action: self.action(a))
            button.grid(row=index // 3, column=index % 3, padx=3, pady=3, sticky='ew'); self.buttons.append(button)
        links = ttk.Frame(frame); links.grid(row=6, column=0, columnspan=3, sticky='w', pady=8)
        for label, target in [('開啟後台', 'http://127.0.0.1:18770/'), ('開啟收銀', 'http://127.0.0.1:18770/pos/'), ('安裝說明', (ROOT / 'LOCAL-RC.md').as_uri())]:
            ttk.Button(links, text=label, command=lambda t=target: webbrowser.open(t)).pack(side='left', padx=3)
        frame.columnconfigure(1, weight=1)

    def close(self):
        if self.busy:
            messagebox.showinfo('執行中', '請等待目前的操作完成。')
        else:
            self.window.destroy()

    def choose(self, var):
        name = filedialog.askopenfilename(title='選擇檔案或 socket')
        if name: var.set(name)

    def action(self, action):
        key = self.keys.get().strip(); socket = self.socket.get().strip()
        if action == 'init' and not key:
            parent = filedialog.askdirectory(title='選擇 checkout 外已建立的 0700 私密資料夾')
            if not parent: return
            key = str(Path(parent) / 'keys.json'); self.keys.set(key)
        if not key or (action != 'init' and not socket):
            messagebox.showerror('缺少路徑', '請指定私密金鑰及 Docker socket 的絕對路徑。'); return
        if action == 'start' and not messagebox.askyesno('首次安裝', '僅限全新、未使用的本機安裝。這會建置並啟動服務。繼續？'): return
        payload = None
        if action == 'first-store':
            self.first_store(); return
        if action == 'first-location':
            self.first_location(); return
        if action in ('SUPERVISOR', 'CASHIER'):
            self.enroll(action); return
        self.run(action, key, socket, payload)

    def first_store(self):
        dialog = tk.Toplevel(self.window); dialog.title('建立唯讀設定帳戶'); dialog.transient(self.window); dialog.grab_set()
        ttk.Label(dialog, text='建立新門市及唯讀設定帳戶；此帳戶不能結帳。').grid(row=0, column=0, columnspan=2, padx=12, pady=8)
        fields = {}
        for i, (key, label) in enumerate([('tenantId','門市 UUID（同 storeId）'), ('adminId','設定帳戶 UUID'), ('storeName','門市名稱'), ('adminName','姓名'), ('adminEmail','電子郵件'), ('password','密碼（16–128 字元）')], 1):
            ttk.Label(dialog, text=label).grid(row=i, column=0, sticky='w', padx=12)
            entry = ttk.Entry(dialog, width=36, show='•' if key == 'password' else ''); entry.grid(row=i, column=1, padx=12, pady=4); fields[key] = entry
            if key in ('tenantId', 'adminId'): entry.insert(0, str(uuid4()))
        def submit():
            data = {k: v.get() for k, v in fields.items()}
            if not all(data.values()) or not 16 <= len(data['password']) <= 128:
                messagebox.showerror('資料不完整', '請填寫全部欄位及 16–128 字元密碼。', parent=dialog); return
            # Retain IDs privately: subsequent location/operator provisioning needs them.
            ids = 'tenantId: ' + data['tenantId'] + '\nadminId: ' + data['adminId']
            if not messagebox.askokcancel('保存識別碼', '請先安全保存以下識別碼；後續設定需要。\n\n' + ids, parent=dialog): return
            payload = json.dumps(data, ensure_ascii=False).encode('utf-8')
            for entry in fields.values(): entry.delete(0, tk.END)
            dialog.destroy(); self.run('first-store', self.keys.get().strip(), self.socket.get().strip(), payload)
        ttk.Button(dialog, text='建立', command=submit).grid(row=7, column=1, sticky='e', padx=12, pady=12)

    def first_location(self):
        dialog = tk.Toplevel(self.window); dialog.title('設定第一庫位（需先停止）'); dialog.transient(self.window); dialog.grab_set()
        ttk.Label(dialog, text='請先停止安裝；記錄全部欄位以供安全重試。').grid(row=0, column=0, columnspan=2, padx=12, pady=8)
        fields = {}
        for i, (key, label) in enumerate([('tenantId','門市 UUID'), ('locationId','庫位 UUID'), ('code','庫位代碼'), ('name','庫位名稱')], 1):
            ttk.Label(dialog, text=label).grid(row=i, column=0, sticky='w', padx=12)
            entry = ttk.Entry(dialog, width=40); entry.grid(row=i, column=1, padx=12, pady=3); fields[key] = entry
            if key == 'locationId': entry.insert(0, str(uuid4()))
        def submit():
            data = {k:v.get() for k,v in fields.items()}
            if not all(data.values()): messagebox.showerror('資料不完整', '請填寫全部欄位。', parent=dialog); return
            if not messagebox.askokcancel('保存識別碼', '請安全保存所有欄位；相同資料才能安全重試。', parent=dialog): return
            data['storeId'] = data['tenantId']
            payload = json.dumps(data, ensure_ascii=False).encode('utf-8')
            dialog.destroy(); self.run('first-location', self.keys.get().strip(), self.socket.get().strip(), payload)
        ttk.Button(dialog, text='設定', command=submit).grid(row=5, column=1, sticky='e', padx=12, pady=12)

    def enroll(self, profile):
        dialog = tk.Toplevel(self.window); dialog.title('登記 ' + profile); dialog.transient(self.window); dialog.grab_set()
        ttk.Label(dialog, text='依授權登記人員；重試須填寫完全相同資料。', wraplength=500).grid(row=0, column=0, columnspan=2, padx=12, pady=8)
        fields = {}
        labels = [('tenantId','門市 UUID'), ('readerId','唯讀設定帳戶 UUID'), ('userId','新使用者 UUID'),
                  ('operationId','操作 UUID'), ('email','電子郵件'), ('fullName','姓名'),
                  ('password','密碼（16–128 字元）'), ('reason','授權原因（勿填個資）')]
        for i, (key, label) in enumerate(labels, 1):
            ttk.Label(dialog, text=label).grid(row=i, column=0, sticky='w', padx=12)
            entry = ttk.Entry(dialog, width=40, show='•' if key == 'password' else '')
            entry.grid(row=i, column=1, padx=12, pady=3); fields[key] = entry
            if key in ('userId', 'operationId'): entry.insert(0, str(uuid4()))
        def submit():
            data = {k: v.get() for k, v in fields.items()}
            if not all(data.values()) or not 16 <= len(data['password']) <= 128:
                messagebox.showerror('資料不完整', '請填寫全部欄位及 16–128 字元密碼。', parent=dialog); return
            data.update(storeId=data['tenantId'], profile=profile,
                        confirmation='ENROLL:' + data['tenantId'] + ':' + data['userId'] + ':' + profile)
            ids = '\n'.join(k + ': ' + data[k] for k in ('tenantId', 'readerId', 'userId', 'operationId'))
            if not messagebox.askokcancel('保存識別碼', '請安全保存識別碼及原因；若中斷，須用完全相同資料重試。\n\n' + ids, parent=dialog): return
            payload = json.dumps(data, ensure_ascii=False).encode('utf-8')
            for entry in fields.values(): entry.delete(0, tk.END)
            dialog.destroy(); self.run('enroll-operator', self.keys.get().strip(), self.socket.get().strip(), payload)
        ttk.Button(dialog, text='登記', command=submit).grid(row=len(labels)+1, column=1, sticky='e', padx=12, pady=12)

    def run(self, action, key, socket, payload):
        self.busy = True
        for button in self.buttons: button.state(['disabled'])
        self.status.set('執行中，請勿同時執行其他安裝操作…')
        def worker():
            args = ['node', str(RELEASE), action, key] + ([] if action == 'init' else [socket])
            try:
                result = subprocess.run(args, input=payload, stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=ROOT, check=False)
                # Never show subprocess output: it may contain configuration or credentials.
                ok = result.returncode == 0
                text = ('完成：' + action + '。請依安裝說明繼續。') if ok else ('未完成：' + action + '。請檢查路徑、Docker 和安裝說明；未輸出敏感診斷。')
            except OSError:
                text = '無法啟動 Node。請安裝 Node 22.12+ 並確認其可供本機使用。'
            def finish():
                self.busy = False
                self.status.set(text)
                for button in self.buttons: button.state(['!disabled'])
            self.window.after(0, finish)
        threading.Thread(target=worker, daemon=True).start()

if __name__ == '__main__':
    if sys.platform == 'win32':
        raise SystemExit('Windows native Docker sockets are not supported by this kit.')
    root = tk.Tk(); Launcher(root); root.mainloop()
