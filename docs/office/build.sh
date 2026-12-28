#!/bin/sh
# build.sh <folder of the unpacked npm package three 0.188> <esbuild>: office.src.js and the parts of three.js it uses, in one file
cd "$(dirname "$0")" && "$2" office.src.js --bundle --minify --format=iife --target=es2022 --alias:three="$1/build/three.module.js" --alias:three/addons="$1/examples/jsm" --outfile=../office.js --legal-comments=inline
