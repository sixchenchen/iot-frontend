# 生产部署手册（阿里云 ECS + Nginx + Vue3/Vite）

> 适用范围：本项目 `iot-frontend`（Vue 3.5 + Vite 8 + npm，history 路由，API 前缀 `/api`）部署到阿里云 ECS，与同机 Spring Boot（8080）通过 Nginx 同源反向代理对接。
>
> 重要约束：目标服务器 2 核 2G，且同时运行 MySQL、Redis、EMQX，**禁止在服务器上执行 `npm install` / `npm run build`**，必须本地构建后上传 `dist`。

---

## 目录

1. [部署前检查](#1-部署前检查)
2. [本地 Vue 生产配置](#2-本地-vue-生产配置)
3. [本地 Windows 构建与上传](#3-本地-windows-构建与上传)
4. [服务器目录初始化与解压](#4-服务器目录初始化与解压)
5. [Nginx 安装与配置](#5-nginx-安装与配置)
6. [安全组与系统防火墙](#6-安全组与系统防火墙)
7. [部署后验证](#7-部署后验证)
8. [更新与回滚](#8-更新与回滚)
9. [常见问题排查](#9-常见问题排查)
10. [可选 HTTPS](#10-可选-https)

---

## 0. 环境信息

| 项目 | 值 |
|---|---|
| 服务器公网 IP | `120.25.222.241` |
| 操作系统 | Alibaba Cloud Linux 3（兼容 RHEL 8） |
| 配置 | 2 核 2G / 40G 云盘 |
| 登录用户 | `root` |
| 前端部署目录 | `/opt/myapp/web` |
| 后端 | Spring Boot JAR，同机 `127.0.0.1:8080` |
| 后端健康检查 | `http://127.0.0.1:8080/actuator/health` |
| 已运行中间件 | MySQL、Redis、EMQX |

**前端项目技术栈与约定**

| 项目 | 值 |
|---|---|
| 框架 | Vue 3.5 + TypeScript |
| 构建工具 | Vite 8（`npm run build` 内含 `vue-tsc` 类型检查） |
| 包管理器 | npm |
| 构建产物 | `dist/` |
| 路由模式 | `createWebHistory()` → **history**（必须 Nginx 回退） |
| API 前缀 | `/api` |
| API 配置方式 | Vite 环境变量 `VITE_API_BASE_URL=/api`（`src/lib/request.ts` 的 axios `baseURL`） |
| WebSocket | SockJS `/ws`（不是 `/api/ws`） |
| 后端静态文件 | `/files/**`（头像、固件等） |
| 健康检查 | `/actuator/health`（Header 常驻轮询） |
| HTTPS | 当前仅 IP 访问，暂用 HTTP；后续有域名再启用 |

---

## 1. 部署前检查

```bash
# 1.1 后端健康（必须为 UP）
curl -s http://127.0.0.1:8080/actuator/health

# 1.2 内存余量：Nginx 常驻仅约 10-20MB，但 2G 机器必须留足余量
free -m
# 要求 available 至少 200MB；若接近 0，先停不必要的进程，或补 swap

# 1.3 80 端口是否被占用（Alibaba Cloud Linux 3 默认不装 httpd）
ss -tlnp | grep :80

# 1.4 系统与 SELinux 状态（SELinux 开启时反代 8080 需额外放行）
cat /etc/os-release | head -3
getenforce
```

若没有 swap，建议补 2G（对 2G 小机非常重要，可显著降低 OOM 风险）：

```bash
fallocate -l 2G /swapfile
chmod 600 /swapfile
mkswap /swapfile
swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab
free -m
```

---

## 2. 本地 Vue 生产配置

### 2.1 `.env.production`

项目当前配置已正确，保持**相对路径**以走同源反向代理：

```ini
# API 基地址：相对路径，由 Nginx 转发到 127.0.0.1:8080
VITE_API_BASE_URL=/api
# SockJS 端点：不要加 /api 前缀
VITE_WS_URL=/ws
```

### 2.2 `vite.config.ts` 要点

| 配置 | 生产说明 |
|---|---|
| `base` | 未显式设置，默认 `/`，与 `root /opt/myapp/web` 完全匹配，**无需修改** |
| `server.proxy` | 仅在本地开发生效，生产由 Nginx 承担；其中 `/api`、`/ws`、`/actuator`、`/files` 四条代理规则即生产 Nginx 需要复刻的路径清单 |
| `build.outDir` | 默认 `dist` |

### 2.3 axios baseURL 与 Nginx 前缀对齐

- `src/lib/request.ts`：`baseURL = import.meta.env.VITE_API_BASE_URL` → `/api`
- 所有接口以 `/api/...` 发出 → Nginx `location /api/ { proxy_pass http://127.0.0.1:8080; }`
- **`proxy_pass` 末尾不要加 `/`**，否则会剥掉 `/api` 前缀导致后端 404
- 后端本身已带 `/api` context-path（实测 `POST /api/auth/captcha` 可直达业务逻辑），因此保持路径原样透传

### 2.4 为什么 history 路由不能 `file://` 打开

`src/router/index.ts` 使用 `createWebHistory()`，路由形如 `/device/mine`、`/ota/records`：

- 这些路径在磁盘上并不存在，`file://` 或未配置回退的静态服务器会直接 404；
- 必须由 Nginx `try_files $uri $uri/ /index.html` 把未知路径交给 SPA 入口，由前端路由接管渲染；
- 若改为 hash 模式（`/index.html#/device/mine`）可免回退，但本项目保持 history，配置回退即可。

---

## 3. 本地 Windows 构建与上传

```powershell
cd d:\data\c_code\html\iot-frontend

# 3.1 安装依赖并构建（构建脚本 = type-check + vite build，产物在 dist\）
npm ci
npm run build

# 3.2 确认产物结构：dist\index.html 与 dist\assets\ 同级
Get-ChildItem .\dist | Select-Object Name

# 3.3 打包（Windows 10+ 自带 tar.exe，保留 POSIX 路径，Linux 解压更稳）
tar.exe -czf dist.tar.gz -C .\dist .
Get-FileHash .\dist.tar.gz -Algorithm SHA256 | Format-List

# 3.4 上传到服务器 /tmp
scp .\dist.tar.gz root@120.25.222.241:/tmp/dist.tar.gz
```

> 备选：`Compress-Archive -Path .\dist\* -DestinationPath dist.zip -Force`，服务器用 `unzip` 解压。tar.gz 体积更小、权限位更可控，推荐前者。

**禁止事项**：不要在服务器执行 `npm install` / `npm run build`，Vite 构建峰值内存会触发 OOM Killer，导致 MySQL/Redis/EMQX 被连带杀掉。

---

## 4. 服务器目录初始化与解压

```bash
mkdir -p /opt/myapp/web /opt/myapp/releases
cd /opt/myapp/web

# 首次部署：解压到 web 根目录，保证 /opt/myapp/web/index.html 存在
tar -xzf /tmp/dist.tar.gz -C /opt/myapp/web

# 校验（必须能看到 index.html 与 assets/）
ls -l /opt/myapp/web/index.html
ls /opt/myapp/web/assets | head -5

# 权限：目录 755、文件 644，属主 root（nginx worker 只读）
chown -R root:root /opt/myapp/web
find /opt/myapp/web -type d -exec chmod 755 {} \;
find /opt/myapp/web -type f -exec chmod 644 {} \;
chmod 755 /opt /opt/myapp
```

校验上传完整性（可选）：

```bash
sha256sum /tmp/dist.tar.gz
# 与本地 Get-FileHash 结果比对
```

---

## 5. Nginx 安装与配置

### 5.1 安装与轻量调优（2G 内存）

```bash
dnf install -y nginx

# 单 worker + 收敛连接数，降低内存占用
sed -i 's/^worker_processes.*/worker_processes 1;/' /etc/nginx/nginx.conf
grep -q 'worker_connections' /etc/nginx/nginx.conf && \
  sed -i 's/worker_connections.*/worker_connections 512;/' /etc/nginx/nginx.conf
```

### 5.2 `/etc/nginx/conf.d/myapp-web.conf`

```nginx
# ============================================================================
# IoT 前端静态站点 + 同机 Spring Boot(8080) 同源反向代理
# 前端：/opt/myapp/web（Vite 产物，history 路由）
# 代理：/api、/ws、/files、/actuator → 127.0.0.1:8080
# ============================================================================

server {
    listen 80;
    server_name 120.25.222.241;

    root  /opt/myapp/web;
    index index.html;

    # 固件包上传是 multipart，需与后端 spring.servlet.multipart.max-file-size 对齐
    client_max_body_size 200m;
    client_body_timeout  120s;

    # ---------------- 压缩：只压文本类 ----------------
    gzip              on;
    gzip_vary         on;
    gzip_min_length   1k;
    gzip_comp_level   5;
    gzip_proxied      any;
    gzip_types        text/plain text/css text/javascript application/javascript
                      application/json application/xml image/svg+xml font/woff2;

    # ---------------- 安全响应头 ----------------
    add_header X-Content-Type-Options nosniff always;
    add_header X-Frame-Options SAMEORIGIN always;
    add_header Referrer-Policy strict-origin-when-cross-origin always;

    # ---------------- SPA 入口：index.html 绝不缓存 ----------------
    location = /index.html {
        add_header Cache-Control "no-cache, no-store, must-revalidate" always;
        expires -1;
        try_files $uri =404;
    }

    # ---------------- 带 hash 的静态资源：长缓存 ----------------
    location /assets/ {
        expires 30d;
        add_header Cache-Control "public, max-age=2592000, immutable" always;
        try_files $uri =404;
    }

    location ~* \.(?:png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot)$ {
        expires 7d;
        add_header Cache-Control "public, max-age=604800" always;
        try_files $uri =404;
    }

    # ---------------- 后端 API（保留 /api 前缀，不重写路径） ----------------
    location /api/ {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_connect_timeout 5s;
        proxy_send_timeout    120s;
        proxy_read_timeout    120s;
        proxy_buffering       off;
    }

    # ---------------- SockJS / WebSocket（实时状态、OTA 进度、指令回执） ----------------
    location /ws/ {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Upgrade           $http_upgrade;
        proxy_set_header Connection        "upgrade";
        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering    off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }

    # ---------------- 头像/固件等由后端提供的静态文件 ----------------
    location /files/ {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        expires 7d;
        add_header Cache-Control "public, max-age=604800" always;
    }

    # ---------------- 健康检查（前端 Header 常驻轮询） ----------------
    location = /actuator/health {
        proxy_pass http://127.0.0.1:8080/actuator/health;
        proxy_set_header Host $host;
        access_log off;
    }

    # ---------------- history 路由回退（必须） ----------------
    location / {
        try_files $uri $uri/ /index.html;
    }

    # ---------------- 可选：直接托管 OTA 固件目录 ----------------
    # 仅当后端返回的固件地址是 /firmware/xxx 且文件落在 /data/firmware 时启用；
    # 若后端返回 /files/firmware/xxx（本项目当前形态），保留上面的 /files/ 即可，勿重复。
    # location /firmware/ {
    #     alias /data/firmware/;
    #     autoindex off;
    #     expires 1h;
    #     add_header Cache-Control "public, max-age=3600" always;
    # }

    access_log /var/log/nginx/myapp-access.log;
    error_log  /var/log/nginx/myapp-error.log warn;
}
```

### 5.3 SELinux（若 `getenforce` 返回 Enforcing）

```bash
# 允许 Nginx 反代到 127.0.0.1:8080
setsebool -P httpd_can_network_connect 1

# 若启用 /firmware/ alias，还需放行读取
chcon -R -t httpd_sys_content_t /data/firmware 2>/dev/null || true
```

### 5.4 校验并启用

```bash
nginx -t
systemctl enable --now nginx
systemctl reload nginx
systemctl status nginx --no-pager
```

---

## 6. 安全组与系统防火墙

### 6.1 阿里云安全组

| 方向 | 端口 | 授权对象 | 动作 |
|---|---|---|---|
| 入方向 | TCP 80 | `0.0.0.0/0` | 放行 |
| 入方向 | TCP 443 | `0.0.0.0/0` | 放行（启用 HTTPS 时） |
| 入方向 | TCP 8080 | — | **删除**（改由 80 反代，不再暴露） |
| 入方向 | 3306 / 6379 / 8885 / 18083 | — | **禁止**对 `0.0.0.0/0` 开放，仅内网或指定 IP |

> `18083` 为 EMQX Dashboard、`8885` 为内部用途，一律通过 SSH 隧道访问：
> `ssh -L 18083:127.0.0.1:18083 root@120.25.222.241`

### 6.2 firewalld（若启用）

```bash
systemctl is-active firewalld

firewall-cmd --permanent --add-service=http
firewall-cmd --permanent --add-service=https   # 需要 HTTPS 时
firewall-cmd --permanent --remove-port=8080/tcp
firewall-cmd --reload
firewall-cmd --list-all
```

> 设备侧 MQTT 若需公网接入（1883/8883），按业务单独放行；其余内部端口不要对公网开放。

---

## 7. 部署后验证

### 7.1 服务器端

```bash
# 首页与静态资源
curl -I http://127.0.0.1/
curl -I http://127.0.0.1/assets/$(ls /opt/myapp/web/assets | grep -m1 '\.js$')

# history 路由回退：必须 200 + index.html，而不是 404
curl -I http://127.0.0.1/device/mine
curl -s http://127.0.0.1/ota/records | head -3

# API 反代（验证码为免认证接口，最适合做联通性验证）
curl -i -X POST http://127.0.0.1/api/auth/captcha \
  -H 'Content-Type: application/json' -d '{"type":"image"}'

# 带 Origin 再测一次：确认后端 CORS 白名单已包含 http://120.25.222.241
# 否则会返回 403 "Invalid CORS request"
curl -i -X POST http://127.0.0.1/api/auth/captcha \
  -H 'Content-Type: application/json' \
  -H 'Origin: http://120.25.222.241' -d '{"type":"image"}'

# WebSocket 握手（SockJS info 接口）
curl -i 'http://127.0.0.1/ws/info?t=1'

# 后端健康经前端入口
curl -s http://127.0.0.1/actuator/health
```

### 7.2 浏览器端

1. 访问 `http://120.25.222.241/` → 登录页验证码正常显示；
2. 登录成功 → 设备列表有数据（`/api/device/**` 反代正常）；
3. 进入设备详情 → 状态值随设备上报变化（`/ws` 通、实时通道正常）；
4. 在 `/device/mine` 按 F5 刷新 → 页面正常不 404（history fallback 生效）；
5. 打开开发者工具 Network：无跨域报错、无 502/504、`/api` 请求均为 200。

### 7.3 日志

```bash
tail -f /var/log/nginx/myapp-error.log
tail -f /var/log/nginx/myapp-access.log
journalctl -u nginx -n 50 --no-pager
```

---

## 8. 更新与回滚

### 8.1 更新流程

```bash
# ===== 服务器端 =====
cd /opt/myapp/web

# 1) 备份当前版本
tar -czf /opt/myapp/releases/web-$(date +%Y%m%d%H%M).tar.gz .

# 2) 仅保留最近 5 份备份
ls -1t /opt/myapp/releases/web-*.tar.gz | tail -n +6 | xargs -r rm -f

# 3) 替换（先清空再解压，避免旧 hash 资源残留）
rm -rf /opt/myapp/web/* /opt/myapp/web/.[!.]* 2>/dev/null
tar -xzf /tmp/dist.tar.gz -C /opt/myapp/web

# 4) 权限与生效
chown -R root:root /opt/myapp/web
find /opt/myapp/web -type d -exec chmod 755 {} \;
find /opt/myapp/web -type f -exec chmod 644 {} \;
nginx -t && systemctl reload nginx
```

本地一行式（PowerShell）：

```powershell
npm run build; tar.exe -czf dist.tar.gz -C .\dist .; scp .\dist.tar.gz root@120.25.222.241:/tmp/dist.tar.gz
```

### 8.2 回滚流程

```bash
ls -lt /opt/myapp/releases | head

rm -rf /opt/myapp/web/* /opt/myapp/web/.[!.]* 2>/dev/null
tar -xzf /opt/myapp/releases/web-202612261530.tar.gz -C /opt/myapp/web

nginx -t && systemctl reload nginx
curl -I http://127.0.0.1/
```

> 回滚只影响前端静态资源；后端接口变更需另行回滚 JAR。

---

## 9. 常见问题排查

| 现象 | 定位 | 处理 |
|---|---|---|
| 刷新子路由 404 | `location /` 缺 `try_files` | 加 `try_files $uri $uri/ /index.html` |
| 接口 404 | 前缀不一致 | 确认 `VITE_API_BASE_URL=/api` 与 `location /api/` 一致；`proxy_pass` 后**不加** `/` |
| 接口 502 | 后端未启动/端口不符 | `ss -tlnp \| grep 8080`；`journalctl -u <后端服务>` |
| **403 `Invalid CORS request`** | 后端 CORS 白名单不含当前 Origin | 把 `http://120.25.222.241` 加入后端 `cors.allowed-origins` 后重启；临时可在 `location /api/` 内加 `proxy_set_header Origin "";`（仅当后端 CSRF 关闭时可用） |
| 登录页验证码加载失败 | 上述 403，或后端 500 | 先修 CORS；再查后端日志（本项目出现过 `/auth/captcha` 返回 500「系统异常」） |
| 静态资源 404 / 白屏 | `base` 与部署目录不匹配 | 保持 `base: '/'`，产物放在 `/opt/myapp/web` 根下，不要多套一层 `dist/` |
| 头像、固件 404 | 缺 `/files/` 反代或后端目录权限 | 补 `/files/` 反代；检查后端上传目录权限 |
| 实时数据不更新 | `/ws/` 未配置 Upgrade | 按第 5.2 节配置；`curl /ws/info` 应返回 JSON |
| `403 Forbidden` 读文件 | SELinux / 文件权限 | 目录 `755`、文件 `644`；`setsebool -P httpd_can_network_connect 1` |
| 机器卡死 / OOM | 在服务器执行了构建 | 只在本地构建；`worker_processes 1`；`free -m` 观察；必要时加 swap |

---

## 10. 可选 HTTPS

### 方案 A：阿里云免费 DV 证书（推荐）

控制台申请并下载 Nginx 版证书，上传到服务器：

```bash
mkdir -p /etc/nginx/ssl
# 上传 domain.pem / domain.key 到 /etc/nginx/ssl/
chmod 600 /etc/nginx/ssl/domain.key
```

```nginx
# 80 强制跳转 443
server {
    listen 80;
    server_name iot.example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    http2 on;
    server_name iot.example.com;

    ssl_certificate     /etc/nginx/ssl/domain.pem;
    ssl_certificate_key /etc/nginx/ssl/domain.key;
    ssl_protocols       TLSv1.2 TLSv1.3;
    ssl_session_cache   shared:SSL:10m;
    ssl_session_timeout 10m;

    # root、/api、/ws、/files、try_files 等配置与第 5.2 节完全一致
    # WebSocket 无需改写地址：https 下浏览器自动使用 wss
}
```

### 方案 B：Let's Encrypt

```bash
dnf install -y certbot python3-certbot-nginx
certbot --nginx -d iot.example.com --agree-tos -m you@example.com --redirect
systemctl enable --now certbot-renew.timer
```

**HTTPS 注意**

- 后端 CORS 白名单需同步加入 `https://iot.example.com`；
- 混合内容（HTTPS 页面调用 HTTP 接口）会被浏览器拦截，接口必须经 443 同源反代；
- SockJS 会随页面协议自动切换为 `wss`，Nginx 的 `/ws/` 配置无需修改。

---

## 附：本项目强相关的三个提醒

1. **CORS 白名单**：浏览器对所有 POST 请求都会携带 `Origin`，Spring 端 `cors.allowed-origins` 必须包含 `http://120.25.222.241`（以及未来的 HTTPS 域名），否则会出现 403 `Invalid CORS request`——与局域网 IP 联调时的表现完全一致。
2. **`/ws` 与 `/files` 不能漏**：漏 `/ws` 表现为「页面能开、设备状态不实时、OTA 进度不动」；漏 `/files` 表现为「头像、固件文件打不开」。
3. **后端 500 需先修**：即使代理全部正确，若 `/api/auth/captcha` 仍返回 500「系统异常」，验证码无法显示，需优先查看后端日志定位（数据库/Redis/配置/字体等）。
