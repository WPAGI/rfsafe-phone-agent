'use strict';
// Best Deal On has no RF Safe research directory. Implement the optional provider
// interface without importing study files, clients, or URL policy from another site.
const no=()=>false, none=()=>null, empty=()=>[];
module.exports={
  findByTitle:none, search:empty, byUrl:none, tokens:empty, isRetracted:no,
  isKnownUrl:no, urlsOf:empty, isPapersUrl:no, isOffsiteResearchUrl:no,
  load:empty, resetCache:()=>{}, normUrl:none, pageUrl:none,
  SITE:'https://bestdealon.app', DEFAULT_DIR:null, mapQuery:empty
};
