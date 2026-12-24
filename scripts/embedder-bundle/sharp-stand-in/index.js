// transformers imports `sharp` when it starts. The real one needs program files
// for each platform; the bundle embeds text only (#1181).
module.exports = function sharp() {
  throw new Error('images are not supported here');
};
