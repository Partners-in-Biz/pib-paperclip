<?php
/**
 * schema, redirects, robots, sitemap, plugins and the log ring buffer.
 */

pibt_test(
	'schema set/remove and Yoast graph output',
	function () {
		pibt_pair();
		$GLOBALS['pibt']['adapter'] = 'yoast';
		pibt_add_post( 10, 'about' );

		$org = array(
			'@context' => 'https://schema.org',
			'@type'    => 'Organization',
			'name'     => 'Hunt and Gun',
		);
		$s = pibt_ok( pibt_call( 'schema/set', array( 'site' => true, 'id' => 'org', 'piece' => $org ) ), 'site piece' );
		pibt_eq( 'site', $s['target']['type'], 'site target' );
		pibt_assert( ! isset( $s['pieces'][0]['piece']['@context'] ), '@context stripped' );

		$faq = array(
			'@type' => 'FAQPage',
			'@id'   => 'https://example.test/about/#faq',
			'mainEntity' => array( array( '@type' => 'Question', 'name' => 'Open on Sunday?' ) ),
		);
		pibt_ok( pibt_call( 'schema/set', array( 'url' => '/about/', 'id' => 'faq', 'piece' => $faq ) ), 'page piece' );
		$g = pibt_ok( pibt_call( 'schema/get', array( 'postId' => 10 ) ), 'schema/get' );
		pibt_eq( 'faq', $g['pieces'][0]['id'], 'stored piece id' );
		pibt_assert( is_array( get_post_meta( 10, '_pib_schema', true ) ), 'stored in _pib_schema' );
		pibt_assert( is_array( get_option( 'pib_connector_schema_site' ) ), 'stored in pib_connector_schema_site' );

		$GLOBALS['pibt']['query'] = array( 'front_page' => false, 'home' => false, 'singular' => true, 'id' => 10 );
		$graph = apply_filters( 'wpseo_schema_graph', array( array( '@type' => 'WebPage' ) ), null );
		pibt_eq( 3, count( $graph ), 'two pieces appended to the Yoast graph' );
		pibt_eq( 'Organization', $graph[1]['@type'], 'site piece first' );
		pibt_eq( 'https://example.test/#pib-org', $graph[1]['@id'], 'default @id' );
		pibt_eq( 'https://example.test/about/#faq', $graph[2]['@id'], 'own @id kept' );

		// On another page only the site piece is added.
		$GLOBALS['pibt']['query']['id'] = 11;
		pibt_eq( 2, count( apply_filters( 'wpseo_schema_graph', array( array( '@type' => 'WebPage' ) ), null ) ), 'site piece only' );

		$r = pibt_ok( pibt_call( 'schema/set', array( 'postId' => 10, 'id' => 'faq', 'remove' => true ) ), 'remove' );
		pibt_eq( array(), $r['pieces'], 'removed' );
		pibt_ok( pibt_call( 'undo', array( 'changeId' => $r['changeId'] ) ), 'undo remove' );
		$g = pibt_ok( pibt_call( 'schema/get', array( 'postId' => 10 ) ), 'get after undo' );
		pibt_eq( 'FAQPage', $g['pieces'][0]['piece']['@type'], 'piece restored' );
	}
);

pibt_test(
	'schema validation and limits',
	function () {
		pibt_pair();
		pibt_add_post( 10, 'about' );
		$p = array( '@type' => 'Thing', 'name' => 'x' );
		pibt_err( pibt_call( 'schema/set', array( 'postId' => 10, 'id' => 'Bad_ID', 'piece' => $p ) ), 400, 'pib_bad_request', 'bad id' );
		pibt_err( pibt_call( 'schema/set', array( 'postId' => 10, 'id' => 'x', 'piece' => array( 'name' => 'no type' ) ) ), 400, 'pib_bad_request', 'no @type' );
		pibt_err( pibt_call( 'schema/set', array( 'postId' => 10, 'id' => 'x', 'piece' => array( array( '@type' => 'Thing' ) ) ) ), 400, 'pib_bad_request', 'list, not object' );
		pibt_err( pibt_call( 'schema/set', array( 'postId' => 10, 'id' => 'x', 'piece' => array( '@type' => 'Thing', 'name' => '</script><script>alert(1)</script>' ) ) ), 400, 'pib_bad_request', 'script tag' );
		pibt_err( pibt_call( 'schema/set', array( 'postId' => 10, 'id' => 'x', 'piece' => array( '@type' => 'Thing', 'text' => str_repeat( 'a', 21000 ) ) ) ), 400, 'pib_bad_request', 'over 20 KB' );
		for ( $i = 1; $i <= 20; $i++ ) {
			pibt_ok( pibt_call( 'schema/set', array( 'postId' => 10, 'id' => 'p' . $i, 'piece' => $p ) ), "piece $i" );
		}
		pibt_err( pibt_call( 'schema/set', array( 'postId' => 10, 'id' => 'p21', 'piece' => $p ) ), 422, 'pib_limit', '21st piece' );
		pibt_ok( pibt_call( 'schema/set', array( 'postId' => 10, 'id' => 'p5', 'piece' => $p ) ), 'replacing an existing piece is fine' );
	}
);

pibt_test(
	'schema output without an SEO plugin is one ld+json script with @graph',
	function () {
		pibt_pair();
		$GLOBALS['pibt']['adapter'] = 'none';
		pibt_ok( pibt_call( 'schema/set', array( 'site' => true, 'id' => 'org', 'piece' => array( '@type' => 'Organization', 'name' => 'A<b>' ) ) ), 'set' );
		ob_start();
		PIB_Connector_Schema::print_head_graph();
		$html = ob_get_clean();
		pibt_assert( 1 === substr_count( $html, '<script type="application/ld+json"' ), 'one script' );
		pibt_assert( false !== strpos( $html, '"@graph"' ), '@graph' );
		pibt_assert( false === strpos( $html, 'A<b>' ), 'HTML hex-escaped' );
	}
);

pibt_test(
	'schema merge into real Agri Studies Yoast @graph by exact @id',
	function () {
		pibt_pair();
		$GLOBALS['pibt']['adapter'] = 'yoast';
		update_option( 'show_on_front', 'page' );
		update_option( 'page_on_front', 5 );
		pibt_add_post( 5, 'home' );

		$yoast_graph = array(
			array(
				'@type'              => 'WebPage',
				'@id'                => 'https://agristudies.co.za/',
				'url'                => 'https://agristudies.co.za/',
				'name'               => 'Agri Studies | Online Agricultural Courses & Certificates',
				'isPartOf'           => array( '@id' => 'https://agristudies.co.za/#website' ),
				'about'              => array( '@id' => 'https://agristudies.co.za/#organization' ),
				'primaryImageOfPage' => array( '@id' => 'https://agristudies.co.za/#primaryimage' ),
				'image'              => array( '@id' => 'https://agristudies.co.za/#primaryimage' ),
				'thumbnailUrl'       => 'https://agristudies.co.za/AgriLogo.png',
				'description'        => 'South Africa’s trusted online platform for accredited and certified agricultural education.',
				'breadcrumb'         => array( '@id' => 'https://agristudies.co.za/#breadcrumb' ),
				'inLanguage'         => 'en-US',
			),
			array(
				'@type'      => 'ImageObject',
				'inLanguage' => 'en-US',
				'@id'        => 'https://agristudies.co.za/#primaryimage',
				'url'        => 'https://agristudies.co.za/AgriLogo.png',
				'contentUrl' => 'https://agristudies.co.za/AgriLogo.png',
			),
			array(
				'@type'           => 'BreadcrumbList',
				'@id'             => 'https://agristudies.co.za/#breadcrumb',
				'itemListElement' => array(
					array(
						'@type'    => 'ListItem',
						'position' => 1,
						'name'     => 'Home',
					),
				),
			),
			array(
				'@type'           => 'WebSite',
				'@id'             => 'https://agristudies.co.za/#website',
				'url'             => 'https://agristudies.co.za/',
				'name'            => 'Agri Studies',
				'description'     => '',
				'publisher'       => array( '@id' => 'https://agristudies.co.za/#organization' ),
				'potentialAction' => array(
					array(
						'@type'       => 'SearchAction',
						'target'      => array(
							'@type'       => 'EntryPoint',
							'urlTemplate' => 'https://agristudies.co.za/?s={search_term_string}',
						),
						'query-input' => array(
							'@type'         => 'PropertyValueSpecification',
							'valueRequired' => true,
							'valueName'     => 'search_term_string',
						),
					),
				),
				'inLanguage'      => 'en-US',
			),
			array(
				'@type'  => 'Organization',
				'@id'    => 'https://agristudies.co.za/#organization',
				'name'   => 'Agri Studies',
				'url'    => 'https://agristudies.co.za/',
				'logo'   => array(
					'@type'      => 'ImageObject',
					'inLanguage' => 'en-US',
					'@id'        => 'https://agristudies.co.za/#/schema/logo/image/',
					'url'        => 'https://agristudies.co.za/wp-content/uploads/2026/02/AgriStudies_logo_transparent.png',
					'contentUrl' => 'https://agristudies.co.za/wp-content/uploads/2026/02/AgriStudies_logo_transparent.png',
					'width'      => 1024,
					'height'     => 1024,
					'caption'    => 'Agri Studies',
				),
				'image'  => array( '@id' => 'https://agristudies.co.za/#/schema/logo/image/' ),
				'sameAs' => array( 'https://www.facebook.com/people/Agri-Studies-SA/100094292175821/' ),
			),
			array(
				'@type'      => 'FAQPage',
				'@id'        => 'https://agristudies.co.za/#pib-faq-home',
				'mainEntity' => array(
					array(
						'@type'          => 'Question',
						'name'           => 'Who should take AgriStudies courses?',
						'acceptedAnswer' => array(
							'@type' => 'Answer',
							'text'  => 'AgriStudies courses are suitable for beginner farmers and farm managers.',
						),
					),
				),
			),
		);

		$desc = 'South Africa’s trusted online platform for accredited and certified agricultural education.';
		pibt_ok(
			pibt_call(
				'schema/set',
				array(
					'postId' => 5,
					'id'     => 'org-details',
					'piece'  => array(
						'@type'        => 'Organization',
						'@id'          => 'https://agristudies.co.za/#organization',
						'description'  => $desc,
						'contactPoint' => array(
							'@type'       => 'ContactPoint',
							'telephone'   => '+27645978183',
							'contactType' => 'customer support',
						),
					),
				)
			),
			'set org-details'
		);
		pibt_ok(
			pibt_call(
				'schema/set',
				array(
					'postId' => 5,
					'id'     => 'website-details',
					'piece'  => array(
						'@type'       => 'WebSite',
						'@id'         => 'https://agristudies.co.za/#website',
						'description' => $desc,
					),
				)
			),
			'set website-details'
		);

		$GLOBALS['pibt']['query'] = array( 'front_page' => true, 'home' => false, 'singular' => true, 'id' => 5 );
		$merged = apply_filters( 'wpseo_schema_graph', $yoast_graph, null );

		pibt_eq( 6, count( $merged ), 'no duplicate nodes appended' );

		$orgs     = array();
		$websites = array();
		foreach ( $merged as $node ) {
			if ( isset( $node['@type'] ) && 'Organization' === $node['@type'] ) {
				$orgs[] = $node;
			}
			if ( isset( $node['@type'] ) && 'WebSite' === $node['@type'] ) {
				$websites[] = $node;
			}
		}
		pibt_eq( 1, count( $orgs ), 'single Organization node' );
		pibt_eq( 1, count( $websites ), 'single WebSite node' );

		// Merged in-place at Yoast's original indices.
		pibt_assert( 'https://agristudies.co.za/#website' === $merged[3]['@id'], 'exact byte-for-byte WebSite @id' );
		pibt_eq( 'Agri Studies', $merged[3]['name'], 'WebSite name preserved' );
		pibt_eq( 'https://agristudies.co.za/', $merged[3]['url'], 'WebSite url preserved' );
		pibt_eq( array( '@id' => 'https://agristudies.co.za/#organization' ), $merged[3]['publisher'], 'WebSite publisher preserved' );
		pibt_eq( 'en-US', $merged[3]['inLanguage'], 'WebSite inLanguage preserved' );
		pibt_eq( 1, count( $merged[3]['potentialAction'] ), 'WebSite potentialAction preserved' );
		pibt_assert( is_string( $merged[3]['description'] ) && $desc === $merged[3]['description'], 'WebSite empty description overwritten with string' );

		pibt_assert( 'https://agristudies.co.za/#organization' === $merged[4]['@id'], 'exact byte-for-byte Organization @id' );
		pibt_eq( 'Agri Studies', $merged[4]['name'], 'Organization name preserved' );
		pibt_eq( 'https://agristudies.co.za/', $merged[4]['url'], 'Organization url preserved' );
		pibt_eq( 1024, $merged[4]['logo']['width'], 'Organization logo preserved' );
		pibt_eq( array( '@id' => 'https://agristudies.co.za/#/schema/logo/image/' ), $merged[4]['image'], 'Organization image preserved' );
		pibt_eq( array( 'https://www.facebook.com/people/Agri-Studies-SA/100094292175821/' ), $merged[4]['sameAs'], 'Organization sameAs preserved' );
		pibt_eq( $desc, $merged[4]['description'], 'Organization description merged' );
		pibt_eq(
			array(
				'@type'       => 'ContactPoint',
				'telephone'   => '+27645978183',
				'contactType' => 'customer support',
			),
			$merged[4]['contactPoint'],
			'Organization contactPoint merged'
		);

		// Untouched sibling nodes.
		pibt_eq( 'WebPage', $merged[0]['@type'], 'WebPage untouched' );
		pibt_eq( 'ImageObject', $merged[1]['@type'], 'ImageObject untouched' );
		pibt_eq( 'BreadcrumbList', $merged[2]['@type'], 'BreadcrumbList untouched' );
		pibt_eq( 'FAQPage', $merged[5]['@type'], 'FAQPage untouched' );
	}
);

pibt_test(
	'schema merge @type combinations, shallow overwrite, append, synthetic @id and site+page order',
	function () {
		pibt_pair();
		$GLOBALS['pibt']['adapter'] = 'yoast';
		pibt_add_post( 20, 'services' );

		$yoast = array(
			array( '@id' => 'https://example.test/#t1', '@type' => 'Organization', 'keep' => 1 ),
			array( '@id' => 'https://example.test/#t2', '@type' => array( 'Organization', 'LocalBusiness' ), 'keep' => 2 ),
			array( '@id' => 'https://example.test/#t3', '@type' => array( 'Organization', 'LocalBusiness' ), 'keep' => 3 ),
			array( '@id' => 'https://example.test/#t4', '@type' => 'Organization', 'keep' => 4 ),
			array( '@id' => 'https://example.test/#t5', '@type' => array( 'Organization', 'LocalBusiness' ), 'keep' => 5 ),
			array(
				'@id'          => 'https://example.test/#shallow',
				'@type'        => 'Organization',
				'name'         => 'Original Name',
				'description'  => 'Non-empty',
				'contactPoint' => array(
					'@type'     => 'ContactPoint',
					'telephone' => '+27110000000',
					'areaServed' => 'ZA',
				),
			),
		);

		// All 5 @type rules.
		pibt_ok( pibt_call( 'schema/set', array( 'postId' => 20, 'id' => 't1', 'piece' => array( '@id' => 'https://example.test/#t1', '@type' => 'LocalBusiness' ) ) ), 't1' );
		pibt_ok( pibt_call( 'schema/set', array( 'postId' => 20, 'id' => 't2', 'piece' => array( '@id' => 'https://example.test/#t2', '@type' => 'Organization' ) ) ), 't2' );
		pibt_ok( pibt_call( 'schema/set', array( 'postId' => 20, 'id' => 't3', 'piece' => array( '@id' => 'https://example.test/#t3', '@type' => 'EducationalOrganization' ) ) ), 't3' );
		pibt_ok( pibt_call( 'schema/set', array( 'postId' => 20, 'id' => 't4', 'piece' => array( '@id' => 'https://example.test/#t4', '@type' => array( 'Organization', 'EducationalOrganization' ) ) ) ), 't4' );
		pibt_ok( pibt_call( 'schema/set', array( 'postId' => 20, 'id' => 't5', 'piece' => array( '@id' => 'https://example.test/#t5', '@type' => array( 'Organization', 'EducationalOrganization' ) ) ) ), 't5' );

		// Shallow overwrite: contactPoint replaced wholesale, description overwritten with "".
		pibt_ok(
			pibt_call(
				'schema/set',
				array(
					'postId' => 20,
					'id'     => 'shallow',
					'piece'  => array(
						'@id'          => 'https://example.test/#shallow',
						'@type'        => 'Organization',
						'description'  => '',
						'contactPoint' => array(
							'@type'       => 'ContactPoint',
							'telephone'   => '+27220000000',
							'contactType' => 'sales',
						),
					),
				)
			),
			'shallow'
		);

		// Non-matching @id (including exact-string trailing-slash mismatch) appends.
		pibt_ok( pibt_call( 'schema/set', array( 'postId' => 20, 'id' => 'nomatch', 'piece' => array( '@id' => 'https://example.test/#t1/', '@type' => 'Organization', 'name' => 'Slash Mismatch' ) ) ), 'nomatch' );

		// Missing @id gets synthetic #pib-<id> and appends.
		pibt_ok( pibt_call( 'schema/set', array( 'postId' => 20, 'id' => 'noid', 'piece' => array( '@type' => 'Service', 'name' => 'Consulting' ) ) ), 'noid' );

		// site + page merge order on same @id: site runs first, page overrides site.
		pibt_ok(
			pibt_call(
				'schema/set',
				array(
					'site'  => true,
					'id'    => 'site-org',
					'piece' => array(
						'@id'          => 'https://example.test/#t1',
						'@type'        => 'Organization',
						'fromSite'     => 'kept',
						'sharedField'  => 'from-site',
					),
				)
			),
			'site piece'
		);
		pibt_ok(
			pibt_call(
				'schema/set',
				array(
					'postId' => 20,
					'id'     => 'page-org',
					'piece'  => array(
						'@id'         => 'https://example.test/#t1',
						'@type'       => 'LocalBusiness',
						'sharedField' => 'from-page',
						'fromPage'    => 'added',
					),
				)
			),
			'page piece'
		);

		$GLOBALS['pibt']['query'] = array( 'front_page' => false, 'home' => false, 'singular' => true, 'id' => 20 );
		$out = apply_filters( 'wpseo_schema_graph', $yoast, null );

		// 6 original Yoast nodes + 2 appended (nomatch, noid).
		pibt_eq( 8, count( $out ), '6 merged in-place + 2 appended' );

		pibt_eq( 'LocalBusiness', $out[0]['@type'], '1: string + string -> piece wins' );
		pibt_eq( 1, $out[0]['keep'], 't1 Yoast field preserved' );
		pibt_eq( 'kept', $out[0]['fromSite'], 'site-only field preserved after page merge' );
		pibt_eq( 'from-page', $out[0]['sharedField'], 'page overrides site on same @id' );
		pibt_eq( 'added', $out[0]['fromPage'], 'page-only field merged' );

		pibt_eq( array( 'Organization', 'LocalBusiness' ), $out[1]['@type'], '2: array + string in array -> keep existing array' );
		pibt_eq( 2, $out[1]['keep'], 't2 Yoast field preserved' );

		pibt_eq( 'EducationalOrganization', $out[2]['@type'], '3: array + string not in array -> piece wins' );
		pibt_eq( 3, $out[2]['keep'], 't3 Yoast field preserved' );

		pibt_eq( array( 'Organization', 'EducationalOrganization' ), $out[3]['@type'], '4: string + array -> piece wins' );
		pibt_eq( 4, $out[3]['keep'], 't4 Yoast field preserved' );

		pibt_eq( array( 'Organization', 'EducationalOrganization' ), $out[4]['@type'], '5: array + array -> piece wins' );
		pibt_eq( 5, $out[4]['keep'], 't5 Yoast field preserved' );

		pibt_eq( 'Original Name', $out[5]['name'], 'shallow: omitted key preserved' );
		pibt_assert( '' === $out[5]['description'], 'shallow: description overwritten wholesale with empty string' );
		pibt_eq(
			array(
				'@type'       => 'ContactPoint',
				'telephone'   => '+27220000000',
				'contactType' => 'sales',
			),
			$out[5]['contactPoint'],
			'shallow: contactPoint replaced wholesale (old areaServed gone)'
		);

		pibt_eq( 'https://example.test/#t1/', $out[6]['@id'], 'exact-string mismatch appended' );
		pibt_eq( 'https://example.test/services/#pib-noid', $out[7]['@id'], 'missing @id synthetic #pib-<id> appended' );
	}
);

pibt_test(
	'schema standalone print_head_graph deduplicates matching @id across site and page',
	function () {
		pibt_pair();
		$GLOBALS['pibt']['adapter'] = 'none';
		pibt_add_post( 30, 'contact' );

		pibt_ok(
			pibt_call(
				'schema/set',
				array(
					'site'  => true,
					'id'    => 'org',
					'piece' => array(
						'@id'         => 'https://example.test/#organization',
						'@type'       => array( 'Organization', 'LocalBusiness' ),
						'name'        => 'Example Co',
						'description' => 'Site description',
					),
				)
			),
			'site org'
		);
		pibt_ok(
			pibt_call(
				'schema/set',
				array(
					'postId' => 30,
					'id'     => 'org-page',
					'piece'  => array(
						'@id'         => 'https://example.test/#organization',
						'@type'       => 'Organization',
						'description' => 'Page override',
						'telephone'   => '+27123456789',
					),
				)
			),
			'page org'
		);
		pibt_ok(
			pibt_call(
				'schema/set',
				array(
					'postId' => 30,
					'id'     => 'faq',
					'piece'  => array(
						'@type' => 'FAQPage',
					),
				)
			),
			'page faq'
		);

		$GLOBALS['pibt']['query'] = array( 'front_page' => false, 'home' => false, 'singular' => true, 'id' => 30 );
		ob_start();
		PIB_Connector_Schema::print_head_graph();
		$html = ob_get_clean();

		pibt_assert( 1 === preg_match( '/<script[^>]*>(.*)<\/script>/s', $html, $m ), 'script extracted' );
		$decoded = json_decode( $m[1], true );
		pibt_eq( 2, count( $decoded['@graph'] ), 'matching @id deduplicated into 2 graph nodes' );
		pibt_eq( 'https://example.test/#organization', $decoded['@graph'][0]['@id'], 'merged node @id' );
		pibt_eq( array( 'Organization', 'LocalBusiness' ), $decoded['@graph'][0]['@type'], 'array @type preserved in standalone merge' );
		pibt_eq( 'Example Co', $decoded['@graph'][0]['name'], 'site name preserved' );
		pibt_eq( 'Page override', $decoded['@graph'][0]['description'], 'page overrides site description' );
		pibt_eq( '+27123456789', $decoded['@graph'][0]['telephone'], 'page field added' );
		pibt_eq( 'https://example.test/contact/#pib-faq', $decoded['@graph'][1]['@id'], 'synthetic @id appended' );
	}
);

pibt_test(
	'redirects: normalisation, loops, 410, delete, undo',
	function () {
		pibt_pair();
		$r = pibt_ok( pibt_call( 'redirects/set', array( 'from' => 'Old-Page/?utm=x', 'to' => '/new-page/', 'code' => 301 ) ), 'set' );
		pibt_eq( '/old-page', $r['redirect']['from'], 'normalised from' );
		pibt_eq( 301, $r['redirect']['code'], 'code' );
		pibt_eq( '/', PIB_Connector_Redirects::normalize_from( '/' ), 'root stays /' );
		pibt_eq( '/a/b', PIB_Connector_Redirects::normalize_from( 'https://example.test//A//b/#x' ), 'same-host absolute from' );

		pibt_err( pibt_call( 'redirects/set', array( 'from' => '/x', 'to' => '/X/', 'code' => 301 ) ), 422, 'pib_redirect_loop', 'to equals from' );
		pibt_err( pibt_call( 'redirects/set', array( 'from' => '/new-page', 'to' => 'https://example.test/Old-Page', 'code' => 302 ) ), 422, 'pib_redirect_loop', 'two-step loop' );
		pibt_ok( pibt_call( 'redirects/set', array( 'from' => '/b', 'to' => '/c', 'code' => 301 ) ), 'b→c' );
		pibt_ok( pibt_call( 'redirects/set', array( 'from' => '/c', 'to' => '/d', 'code' => 308 ) ), 'c→d' );
		pibt_err( pibt_call( 'redirects/set', array( 'from' => '/d', 'to' => '/b', 'code' => 301 ) ), 422, 'pib_redirect_loop', 'three-step loop' );
		pibt_ok( pibt_call( 'redirects/set', array( 'from' => '/d', 'to' => 'https://other.example/b', 'code' => 301 ) ), 'external target' );

		pibt_err( pibt_call( 'redirects/set', array( 'from' => '/e', 'to' => '/f', 'code' => 303 ) ), 400, 'pib_bad_request', 'bad code' );
		pibt_err( pibt_call( 'redirects/set', array( 'from' => '/e', 'code' => 301 ) ), 400, 'pib_bad_request', 'missing to' );
		pibt_err( pibt_call( 'redirects/set', array( 'from' => '/e', 'to' => 'javascript:alert(1)', 'code' => 301 ) ), 400, 'pib_bad_request', 'javascript to' );
		pibt_err( pibt_call( 'redirects/set', array( 'from' => '/e', 'to' => '//evil.example', 'code' => 301 ) ), 400, 'pib_bad_request', 'protocol-relative to' );
		pibt_err( pibt_call( 'redirects/set', array( 'from' => 'https://evil.example/e', 'to' => '/f', 'code' => 301 ) ), 400, 'pib_bad_request', 'foreign from' );

		$gone = pibt_ok( pibt_call( 'redirects/set', array( 'from' => '/discontinued', 'code' => 410 ) ), '410 without to' );
		pibt_eq( null, $gone['redirect']['to'], '410 has no to' );

		$m = PIB_Connector_Redirects::match_request( '/OLD-page/?a=1' );
		pibt_eq( '/old-page', $m[0], 'request matching is normalised' );
		pibt_eq( null, PIB_Connector_Redirects::match_request( '/nothing' ), 'no match' );

		$list = pibt_ok( pibt_call( 'redirects/list' ), 'list' );
		pibt_eq( 'connector', $list['provider'], 'provider' );
		pibt_eq( 5, count( $list['redirects'] ), 'count' );
		pibt_assert( array_key_exists( 'hits', $list['redirects'][0] ) && array_key_exists( 'lastHit', $list['redirects'][0] ), 'hits fields' );

		$del = pibt_ok( pibt_call( 'redirects/delete', array( 'from' => '/OLD-PAGE' ) ), 'delete' );
		pibt_eq( true, $del['removed'], 'removed' );
		pibt_eq( false, pibt_ok( pibt_call( 'redirects/delete', array( 'from' => '/old-page' ) ), 'delete again' )['removed'], 'already gone' );
		pibt_ok( pibt_call( 'undo', array( 'changeId' => $del['changeId'] ) ), 'undo delete' );
		$all = PIB_Connector_Redirects::all();
		pibt_eq( '/new-page/', $all['/old-page']['to'], 'redirect restored' );

		$upd = pibt_ok( pibt_call( 'redirects/set', array( 'from' => '/old-page', 'to' => '/newer', 'code' => 302 ) ), 'update' );
		pibt_ok( pibt_call( 'undo', array( 'changeId' => $upd['changeId'] ) ), 'undo update' );
		$all = PIB_Connector_Redirects::all();
		pibt_eq( 301, $all['/old-page']['code'], 'previous code restored' );
	}
);

pibt_test(
	'robots: unsafe Disallow refused, blog_public never set to 0',
	function () {
		pibt_pair();
		pibt_err( pibt_call( 'robots/set', array( 'extraLines' => "Disallow: /" ) ), 422, 'pib_unsafe', 'Disallow: / in WP\'s * group' );
		pibt_err( pibt_call( 'robots/set', array( 'extraLines' => "User-agent: *\r\nDisallow: /   # all" ) ), 422, 'pib_unsafe', 'explicit *' );
		pibt_err( pibt_call( 'robots/set', array( 'extraLines' => "User-agent: Bingbot\nUser-agent: *\nDisallow: /*" ) ), 422, 'pib_unsafe', '* in a multi-agent group' );
		pibt_ok( pibt_call( 'robots/set', array( 'extraLines' => "User-agent: GPTBot\nDisallow: /" ) ), 'Disallow: / for one bot is allowed' );
		pibt_ok( pibt_call( 'robots/set', array( 'extraLines' => "User-agent: *\nDisallow: /private/" ) ), 'path disallow ok' );
		pibt_err( pibt_call( 'robots/set', array( 'extraLines' => str_repeat( "Disallow: /x/\n", 400 ) ) ), 400, 'pib_bad_request', 'over 4 KB' );

		$g = pibt_ok( pibt_call( 'robots/get' ), 'robots/get' );
		pibt_assert( false !== strpos( $g['robotsTxt'], "# PiB Connector\nUser-agent: *\nDisallow: /private/\n# /PiB Connector" ), 'rendered with markers: ' . $g['robotsTxt'] );

		update_option( 'blog_public', '0' );
		$s = pibt_ok( pibt_call( 'robots/set', array( 'allowSearchEngines' => true ) ), 'allow' );
		pibt_eq( true, $s['blogPublic'], 'blog_public on' );
		pibt_eq( '1', get_option( 'blog_public' ), 'option 1' );

		$u = pibt_ok( pibt_call( 'undo', array( 'changeId' => $s['changeId'] ) ), 'undo allow' );
		pibt_eq( '1', get_option( 'blog_public' ), 'undo never sets blog_public to 0' );
		pibt_eq( 1, count( $u['warnings'] ), 'undo warns' );

		$f = pibt_ok( pibt_call( 'robots/set', array( 'allowSearchEngines' => false, 'extraLines' => null ) ), 'false ignored' );
		pibt_eq( '1', get_option( 'blog_public' ), 'false never discourages' );
		pibt_eq( null, $f['extraLines'], 'extra lines cleared' );
		pibt_assert( ! isset( $GLOBALS['pibt']['options']['pib_connector_robots_extra'] ), 'option removed' );
		foreach ( $GLOBALS['pibt']['options'] as $k => $v ) {
			pibt_assert( ! ( 'blog_public' === $k && '0' === (string) $v ), 'blog_public is never 0' );
		}
	}
);

pibt_test(
	'sitemap exclude ids and Yoast switch',
	function () {
		pibt_pair();
		$GLOBALS['pibt']['adapter'] = 'none';
		pibt_err( pibt_call( 'sitemap/set', array( 'seoPluginSitemap' => false ) ), 422, 'pib_unsupported', 'switch without Yoast' );
		$s = pibt_ok( pibt_call( 'sitemap/set', array( 'excludePostIds' => array( 5, '7', 5 ) ) ), 'exclude' );
		pibt_eq( array( 5, 7 ), $s['excludePostIds'], 'deduplicated ids' );
		pibt_eq( array( 1, 5, 7 ), apply_filters( 'wpseo_exclude_from_sitemap_by_post_ids', array( 1 ) ), 'yoast filter' );
		pibt_eq( array( 5, 7 ), apply_filters( 'rank_math/sitemap/posts_to_exclude', array() ), 'rankmath filter' );
		$args = apply_filters( 'wp_sitemaps_posts_query_args', array( 'post_type' => 'page' ), 'page' );
		pibt_eq( array( 5, 7 ), $args['post__not_in'], 'core filter' );
		pibt_err( pibt_call( 'sitemap/set', array( 'excludePostIds' => array( -1 ) ) ), 400, 'pib_bad_request', 'negative id' );

		$GLOBALS['pibt']['adapter'] = 'yoast';
		update_option( 'wpseo', array( 'enable_xml_sitemap' => true ) );
		$g = pibt_ok( pibt_call( 'sitemap/get' ), 'get' );
		pibt_eq( 'yoast', $g['provider'], 'provider' );
		pibt_eq( 'https://example.test/sitemap_index.xml', $g['url'], 'url' );
		$off = pibt_ok( pibt_call( 'sitemap/set', array( 'seoPluginSitemap' => false ) ), 'switch off' );
		pibt_eq( false, $off['seoPluginSitemap'], 'off' );
		pibt_ok( pibt_call( 'undo', array( 'changeId' => $off['changeId'] ) ), 'undo' );
		pibt_eq( true, WPSEO_Options::get( 'enable_xml_sitemap' ), 'switch restored' );
	}
);

pibt_test(
	'plugins: input validation and zip top-folder check',
	function () {
		pibt_pair();
		PIB_Connector_Settings::set_features( array_merge( PIB_Connector_Settings::features(), array( 'plugins' => true ) ) );
		$sha = str_repeat( 'a', 64 );
		pibt_err( pibt_call( 'plugins/install', array( 'zipUrl' => 'http://x.example/a.zip', 'sha256' => $sha, 'slug' => 'akismet' ) ), 400, 'pib_bad_request', 'http refused' );
		pibt_err( pibt_call( 'plugins/install', array( 'zipUrl' => 'https://x.example/a.zip', 'sha256' => 'abc', 'slug' => 'akismet' ) ), 400, 'pib_bad_request', 'bad sha' );
		pibt_err( pibt_call( 'plugins/install', array( 'zipUrl' => 'https://x.example/a.zip', 'sha256' => $sha, 'slug' => '../etc' ) ), 400, 'pib_bad_request', 'bad slug' );
		pibt_err( pibt_call( 'plugins/install', array( 'zipUrl' => 'https://x.example/a.zip', 'sha256' => $sha, 'slug' => 'pib-connector' ) ), 403, 'pib_forbidden', 'never itself' );
		pibt_err( pibt_call( 'plugins/rollback', array( 'backupId' => '../../wp-config' ) ), 400, 'pib_bad_request', 'bad backup id' );
		pibt_err( pibt_call( 'plugins/rollback', array( 'backupId' => 'akismet-20260101000000' ) ), 404, 'pib_not_found', 'unknown backup' );
		pibt_eq( array( 'backups' => array() ), pibt_ok( pibt_call( 'plugins/backups' ), 'backups' ), 'no backups' );

		if ( class_exists( 'ZipArchive' ) ) {
			$good = WP_CONTENT_DIR . '/good.zip';
			$zip  = new ZipArchive();
			$zip->open( $good, ZipArchive::CREATE | ZipArchive::OVERWRITE );
			$zip->addFromString( 'akismet/akismet.php', '<?php // Plugin Name: A' );
			$zip->addFromString( 'akismet/readme.txt', 'x' );
			$zip->close();
			pibt_eq( true, PIB_Connector_Plugins::check_zip_top_folder( $good, 'akismet' ), 'good zip' );
			pibt_assert( is_wp_error( PIB_Connector_Plugins::check_zip_top_folder( $good, 'other' ) ), 'wrong slug' );

			$bad = WP_CONTENT_DIR . '/bad.zip';
			$zip = new ZipArchive();
			$zip->open( $bad, ZipArchive::CREATE | ZipArchive::OVERWRITE );
			$zip->addFromString( 'akismet/akismet.php', '<?php' );
			$zip->addFromString( 'akismet/../../evil.php', '<?php' );
			$zip->close();
			pibt_assert( is_wp_error( PIB_Connector_Plugins::check_zip_top_folder( $bad, 'akismet' ) ), 'traversal refused' );
			unlink( $good );
			unlink( $bad );
		}
	}
);

pibt_test(
	'plugin install/rollback cannot be undone with undo',
	function () {
		pibt_pair();
		PIB_Connector_Log::record( 'plugins/install', 'plugins', array( 'slug' => 'akismet' ), null, null, array( 'version' => '5' ) );
		$id = PIB_Connector_Log::all()[0]['changeId'];
		pibt_err( pibt_call( 'undo', array( 'changeId' => $id ) ), 422, 'pib_not_undoable', 'use plugins/rollback' );
	}
);

pibt_test(
	'log ring buffer keeps the newest 200',
	function () {
		pibt_pair();
		for ( $i = 1; $i <= 230; $i++ ) {
			PIB_Connector_Log::record( 'robots/set', 'robots', array( 'n' => $i ), null, null, null );
		}
		pibt_eq( 200, count( get_option( 'pib_connector_log' ) ), 'stored entries capped' );
		$log = pibt_ok( pibt_call( 'log' ), 'log' );
		pibt_eq( 200, count( $log['changes'] ), '200 returned by default' );
		pibt_eq( 230, $log['changes'][0]['target']['n'], 'newest first' );
		pibt_eq( 31, $log['changes'][199]['target']['n'], 'oldest kept' );
		pibt_eq( false, $GLOBALS['pibt']['autoload']['pib_connector_log'], 'log autoload off' );
		pibt_eq( 3, count( pibt_ok( pibt_call( 'log', array( 'limit' => 3 ) ), 'limit' )['changes'] ), 'limit' );
		pibt_eq(
			array( 'changeId', 'at', 'actor', 'endpoint', 'target', 'reason', 'before', 'after', 'undone' ),
			array_keys( $log['changes'][0] ),
			'public shape'
		);
	}
);

pibt_test(
	'key option is stored with autoload off',
	function () {
		PIB_Connector_Settings::set_key( PIBT_KEY );
		pibt_assert( in_array( $GLOBALS['pibt']['autoload']['pib_connector_key'], array( false, 'no' ), true ), 'autoload off' );
		pibt_eq( false, PIB_Connector_Settings::set_key( 'pibc_short' ), 'invalid key refused' );
	}
);
