FROM node:24-alpine
LABEL org.opencontainers.image.title="BlueRegion Usage" \
      org.opencontainers.image.source="https://github.com/otrewyi191/BlueRegionUsage" \
      org.opencontainers.image.licenses="Apache-2.0"
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8787
COPY LICENSE server.mjs ./
COPY vendor/ ./vendor/
COPY panel/index.html ./panel/
COPY panel/css/style.css ./panel/css/
COPY panel/js/ ./panel/js/
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD ["node","-e","fetch('http://127.0.0.1:'+process.env.PORT+'/healthz',{signal:AbortSignal.timeout(3500)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "server.mjs"]
