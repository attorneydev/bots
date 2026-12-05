#!/bin/bash
# usage: sock-client.sh <sock-path>; prints server reply or the connect error
exec node -e 'const c=require("net").connect(process.argv[1],()=>c.write(require("os").userInfo().username));
c.on("data",d=>process.stdout.write(d));c.on("error",e=>{console.log("ERR",e.code);process.exit(1)})' "$1"
