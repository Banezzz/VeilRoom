FROM alpine:3.23
RUN apk add --no-cache nftables
COPY deploy/meter.sh /meter.sh
ENTRYPOINT ["sh", "/meter.sh"]
