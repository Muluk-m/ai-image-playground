import { type CanvasSnapshot, type CanvasAnnotation, type CanvasGroup, type CanvasNode, canvasLinkAllowed } from '@image-playground/shared'
import type { Node } from '@xyflow/react'
import {useMemo} from 'react'
import type { CanvasPlacement } from '../lib/arrangeNodes'

export type FlowNode = Node<{ node?: CanvasNode; annotation?: CanvasAnnotation; group?: CanvasGroup }>

interface FlowInputs {
  nodes: FlowNode[]
  snapshot: CanvasSnapshot
  mountedIds: readonly string[] | null
  positions: readonly CanvasPlacement[] | null
  referencePick: boolean
  pickableIds: ReadonlySet<string>
  connectingFrom: { nodeId: string; handleType:'source'|'target' } | null
  connections: boolean
  selectedEdges: readonly string[]
  highlightedEdges: ReadonlySet<string>
  cutLabel: string
  cutConnection: (id:string)=>void
}

// Panning changes the viewport, not the graph. Keep React Flow's element arrays stable.
export function useFlowElements({nodes,snapshot,mountedIds,positions,referencePick,pickableIds,connectingFrom,connections,selectedEdges,highlightedEdges,cutLabel,cutConnection}:FlowInputs){
 const mounted=useMemo(()=>mountedIds ? new Set(mountedIds):null,[mountedIds])
 const displayedNodes=useMemo(()=>{
   if (!referencePick && !connectingFrom && !positions) return mounted ? nodes.filter(n=>mounted.has(n.id)) : nodes
   const arrangementPositions = positions && new Map(positions.map(p=>[p.id,p]))
   return (mounted
                            ? nodes.filter((node) => mounted.has(node.id))
                            : nodes
                          ).map((node) => {
                            const classNames = [
                              referencePick
                                ? pickableIds.has(node.id)
                                  ? 'studio-node-reference-eligible'
                                  : 'studio-node-reference-disabled'
                                : '',
                            ]
                            if (connectingFrom) {
                              if (node.id === connectingFrom.nodeId) {
                                classNames.push('studio-node-connection-source')
                              } else if (node.data.node) {
                                const link =
                                  connectingFrom.handleType === 'target'
                                    ? { source: node.id, target: connectingFrom.nodeId }
                                    : { source: connectingFrom.nodeId, target: node.id }
                                classNames.push(
                                  canvasLinkAllowed(snapshot, link)
                                    ? 'studio-node-connection-eligible'
                                    : 'studio-node-connection-disabled',
                                )
                              } else {
                                classNames.push('studio-node-connection-disabled')
                              }
                            }
                            const position = arrangementPositions?.get(node.id)
                            const className = classNames.filter(Boolean).join(' ') || undefined
                            if (!position && className === node.className) return node
                            return {
                              ...node,
                              ...(position ? { position } : {}),
                              ...(className ? { className } : { className: undefined }),
                            }
                          })
 },[nodes,snapshot,mounted,positions,referencePick,pickableIds,connectingFrom])
 const displayedEdges=useMemo(()=>{
  const selected=new Set(selectedEdges)
  return snapshot.edges.flatMap((edge) => {
                            if (mounted && (!mounted.has(edge.source) || !mounted.has(edge.target)))
                              return []
                            return [
                              {
                                id: edge.id,
                                type: 'reference',
                                source: edge.source,
                                target: edge.target,
                                interactionWidth: 22,
                                hidden: !connections && !referencePick,
                                selected: selected.has(edge.id),
                                data: {
                                  cutLabel: cutLabel,
                                  onCut: () => cutConnection(edge.id),
                                },
                                className: highlightedEdges.has(edge.id)
                                  ? 'studio-edge-lit'
                                  : undefined,
                                zIndex: highlightedEdges.has(edge.id) ? 1 : 0,
                              },
                            ]
                          })
 },[snapshot.edges,mounted,connections,referencePick,selectedEdges,highlightedEdges,cutLabel,cutConnection])
 return {displayedNodes,displayedEdges}
}
