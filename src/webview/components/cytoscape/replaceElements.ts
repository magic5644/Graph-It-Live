import type cytoscape from "cytoscape";

/**
 * Replace the graph's elements: nodes (compounds first) in one batch, edges after it so they paint above
 * compound backgrounds.
 *
 * Edges leave first: Cytoscape styles an element lazily, and an edge whose style is first read during the
 * removal asks its label-sized endpoint for a pool index that is no longer there (`poolIndex` of undefined).
 * A second `showCallGraph` before the first layout has painted (the mount replay) hit that and never posted
 * `callGraphReady`.
 */
export function replaceElements(
  cy: cytoscape.Core,
  nodeElements: cytoscape.ElementDefinition[],
  edgeElements: cytoscape.ElementDefinition[],
): void {
  cy.batch(() => {
    cy.edges().remove();
    cy.nodes().remove();
    cy.add(nodeElements);
  });
  cy.add(edgeElements);
}
