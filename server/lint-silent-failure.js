/** A handler that throws the error away. A comment inside it that says why is enough. */
const nothing = node => !node
  || (node.type === "Identifier" && node.name === "undefined")
  || (node.type === "Literal" && [null, false, ""].includes(node.value))
  || (node.type === "ArrayExpression" && !node.elements.length)
  || (node.type === "ObjectExpression" && !node.properties.length)
  || (/^TS(As|Satisfies)Expression$/.test(node.type) && nothing(node.expression));

export default {
  meta: { type: "problem", schema: [], messages: {
    silent: "Nobody finds out this failed. Log it or handle it. If ignoring it is right, say why in a comment inside.",
  } },
  create(context) {
    const report = node => { if (!context.sourceCode.getCommentsInside(node).length) context.report({ node, messageId: "silent" }); };
    const handler = node => {
      if (node?.type !== "ArrowFunctionExpression" && node?.type !== "FunctionExpression") return;
      const lines = node.body.type === "BlockStatement" ? node.body.body : null;
      if (lines ? !lines.length || (lines.length === 1 && lines[0].type === "ReturnStatement" && nothing(lines[0].argument))
        : nothing(node.body)) report(node);
    };
    return {
      CatchClause(node) { if (!node.body.body.length) report(node.body); },
      "CallExpression[callee.property.name='catch']"(node) { handler(node.arguments[0]); },
      "CallExpression[callee.property.name='then']"(node) { handler(node.arguments[1]); },
    };
  },
};
