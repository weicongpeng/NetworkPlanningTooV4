const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);
const blockList = config.resolver.blockList;

config.resolver.blockList = [
  ...(blockList ? [].concat(blockList) : []),
  /node_modules\/.*\/android\/build\//,
];

module.exports = config;
