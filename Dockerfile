# Use a Node.js 22 Alpine base image for the backend builder
FROM node:22-alpine AS backend-builder

WORKDIR /app

# Copy server manifest and lockfile first to leverage Docker layer caching
COPY server/package.json server/package-lock.json ./server/
# Install production dependencies reproducibly
RUN cd server && npm ci --omit=dev --no-audit

# Copy the server entrypoint and shared PQ crypto module
COPY server/*.js ./server/
COPY worker/ ./worker/
COPY shared/ ./shared/

# Frontend build stage
FROM node:22-alpine AS frontend-builder

WORKDIR /app

# Copy frontend dependencies and lockfile
COPY package.json package-lock.json ./
# Install dependencies reproducibly
RUN npm ci --no-audit

# Copy source code, shared PQ crypto module, and configuration files
COPY vite.config.js LICENSE ./
COPY scripts/build-proof.mjs ./scripts/
COPY shared/ ./shared/
COPY client/ ./client/

# Build the frontend
ARG MEDIA_BUILD=standalone
RUN npm run build -- --mode "$MEDIA_BUILD" && \
    if [ -e dist/usage/index.html ]; then sed -i 's|../assets/|/stats/assets/|g' dist/usage/index.html; fi

# Final stage: minimal runtime image (Alpine 3.21 ships Node.js 22)
FROM alpine:3.21

# Install minimal Node.js and Nginx
RUN apk add --no-cache nodejs nginx && \
    mkdir -p /app/server /app/shared /app/client /run/nginx && \
    rm -rf /var/cache/apk/*

# Copy server dependencies, package manifest ("type": "module"), source, and shared module
COPY --from=backend-builder /app/server/node_modules /app/server/node_modules
COPY --from=backend-builder /app/server/package.json /app/server/package.json
COPY --from=backend-builder /app/server/*.js /app/server/
COPY --from=backend-builder /app/shared/ /app/shared/
COPY --from=backend-builder /app/worker/ /app/worker/
# Symlink /app/node_modules -> /app/server/node_modules so /app/shared/relay-crypto.js resolves @noble/*
# and provide root ESM scope so Node loads /app/shared/*.js cleanly without type warnings
RUN ln -s /app/server/node_modules /app/node_modules && \
    printf '{"type":"module"}\n' > /app/package.json
# Copy built frontend files from the frontend build stage
COPY --from=frontend-builder /app/dist/ /app/client/

# Optimized Nginx configuration
# 优化的 Nginx 配置
RUN cat > /etc/nginx/nginx.conf <<'EOF'
worker_processes 1;
worker_rlimit_nofile 512;
events { 
    worker_connections 128; 
    multi_accept off;
}
http {
    include       mime.types;
    default_type  application/octet-stream;
    
    # Optimization settings
    # 优化设置
    sendfile on;
    tcp_nopush on;
    tcp_nodelay on;
    keepalive_timeout 15;
    types_hash_max_size 1024;
    client_max_body_size 1M;
    client_body_buffer_size 128k;
    
    # Disable access logs to reduce I/O
    # 禁用访问日志以减少 I/O
    access_log off;
    error_log /dev/null;
      # Disable unnecessary features
    # 禁用不需要的功能
    server_tokens off;
    
    # Map to handle WebSocket upgrade detection
    # 映射处理 WebSocket 升级检测
    map $http_upgrade $connection_upgrade {
        default upgrade;
        '' close;
    }

    server {
        listen 80;
        server_name localhost;
        
        location ~ ^/(api/calls|stats/api)(/|$) {
            proxy_pass http://127.0.0.1:8088;
            proxy_set_header Host $host;
            client_max_body_size 256k;
        }
        location = /stats { root /app/client; try_files /usage/index.html =404; add_header Cache-Control "no-store"; }
        location = /stats/ { root /app/client; try_files /usage/index.html =404; add_header Cache-Control "no-store"; }
        location ^~ /stats/assets/ { alias /app/client/assets/; }
        location ^~ /usage/ { return 404; }
        location ^~ /assets/usage- { return 404; }

        # Main location block - handles both HTTP and WebSocket
        # 主位置块 - 处理 HTTP 和 WebSocket
        location / {
            # Check if this is a WebSocket upgrade request
            # 检查是否为 WebSocket 升级请求
            if ($http_upgrade = "websocket") {
                proxy_pass http://127.0.0.1:8088;
                break;
            }
            
            # For WebSocket requests, proxy to Node.js backend
            # 对于 WebSocket 请求，代理到 Node.js 后端
            proxy_http_version 1.1;
            proxy_set_header Upgrade $http_upgrade;
            proxy_set_header Connection $connection_upgrade;
            proxy_set_header Host $host;
            proxy_set_header X-Real-IP $remote_addr;
            proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
            proxy_set_header X-Forwarded-Proto $scheme;
            
            # For regular HTTP requests, serve static files
            # 对于常规 HTTP 请求，提供静态文件
            root /app/client;
            index index.html;
            try_files $uri $uri/ /index.html;
        }
    }
}
EOF

EXPOSE 80

# Set low memory environment variables and remove unsupported options
# 设置低内存环境变量，去除不支持的选项

# Run in the foreground and combine commands to reduce the number of processes
# 使用前台运行并合并命令减少进程数
CMD ["sh", "-c", "node --expose-gc --unhandled-rejections=strict /app/server/server.js & nginx -g 'daemon off;'"]