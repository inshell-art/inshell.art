// Jest's bundled environment still requires parse5 7 through both jsdom and its types.
const { default: JSDOMEnvironment } = require("@jest/environment-jsdom-abstract");
const jsdom = require("jsdom");

module.exports = class HomeEnvironment extends JSDOMEnvironment {
  constructor(config, context) {
    super(config, context, jsdom);
  }
};
